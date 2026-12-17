import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import call, patch


HELPER = Path(__file__).parents[1] / 'synbeat-workspace-quota.py'
WRAPPER = Path(__file__).parents[1] / 'synbeat-workspace-quota-call'
SPEC = importlib.util.spec_from_file_location('synbeat_workspace_quota', HELPER)
quota = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(quota)


class WorkspaceQuotaCommandTests(unittest.TestCase):
    warning_prefix = 'xfs_quota: skipping special file '
    warning = warning_prefix + '/workspace/a/.venv/bin/python3'

    def test_allowed_warning_preserves_stdout(self):
        command = (sys.executable, '-c',
                   f'import os, sys; print(os.environ["LC_ALL"]); print({self.warning!r}, file=sys.stderr)')
        self.assertEqual(quota.run(*command, stderr_ok=(self.warning_prefix,)), 'C\n')

    def test_warning_requires_explicit_allowlist(self):
        command = (sys.executable, '-c', f'import sys; print({self.warning!r}, file=sys.stderr)')
        with self.assertRaisesRegex(RuntimeError, 'skipping special file'):
            quota.run(*command)

    def test_fails_on_other_stderr_alongside_allowed_warning(self):
        command = (sys.executable, '-c', f'import sys; print({self.warning!r}, file=sys.stderr); '
                   'print("xfs_quota: cannot set project on /workspace/a", file=sys.stderr)')
        with self.assertRaisesRegex(RuntimeError, 'cannot set project'):
            quota.run(*command, stderr_ok=(self.warning_prefix,))

    def test_allowed_warning_does_not_override_nonzero_exit(self):
        command = (sys.executable, '-c', f'import sys; print({self.warning!r}, file=sys.stderr); sys.exit(1)')
        with self.assertRaises(subprocess.CalledProcessError):
            quota.run(*command, stderr_ok=(self.warning_prefix,))


class WorkspaceQuotaStateTests(unittest.TestCase):
    def test_executable_scripts_have_unix_shebang_and_line_endings(self):
        scripts = {
            HELPER: b'#!/usr/bin/env python3\n',
            WRAPPER: b'#!/bin/sh\n',
        }
        for script, expected_shebang in scripts.items():
            with self.subTest(script=script.name):
                content = script.read_bytes()
                self.assertTrue(content.startswith(expected_shebang), f'{script.name} has the wrong shebang')
                self.assertNotIn(b'\r', content, f'{script.name} must use LF line endings')

    def test_resolves_hub_uid_from_sudo_caller(self):
        with patch.dict(os.environ, {'SUDO_UID': '1000'}, clear=True):
            self.assertEqual(quota.resolve_hub_uid(None), 1000)

    def test_accepts_existing_official_assistant_directory_with_middle_dot(self):
        with tempfile.TemporaryDirectory() as temporary:
            mount = Path(temporary).resolve()
            base = mount / 'workspace'
            directory = base / '私聊-通用助理 · admin-0814a38f'
            directory.mkdir(parents=True)
            with patch.object(quota, 'MOUNT', mount), patch.object(quota, 'ALLOWED_BASES', (base,)):
                self.assertEqual(quota.validate_workspace(str(directory)), directory)
                with self.assertRaisesRegex(ValueError, 'safe characters'):
                    quota.validate_workspace(str(base / 'invalid\n20000:/another/path'))
                with self.assertRaisesRegex(ValueError, 'workspace directory does not exist'):
                    quota.validate_workspace(str(base / 'missing'))

    def test_rejects_explicit_uid_that_disagrees_with_sudo(self):
        with patch.dict(os.environ, {'SUDO_UID': '1000'}, clear=True):
            with self.assertRaisesRegex(RuntimeError, 'does not match'):
                quota.resolve_hub_uid(1001)

    def test_direct_root_requires_explicit_hub_uid(self):
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaisesRegex(RuntimeError, 'must supply --hub-uid'):
                quota.resolve_hub_uid(None)

    def test_migrates_v1_registry_without_guessing_uid_from_owner(self):
        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary) / 'projects.json'
            state.write_text(json.dumps({'/workspace/a': quota.FIRST_PROJECT_ID}), encoding='utf-8')
            with patch.object(quota, 'STATE', state):
                mapping, migrated = quota.load_state()
            self.assertTrue(migrated)
            self.assertEqual(mapping['/workspace/a'], {'project_id': quota.FIRST_PROJECT_ID})

    def test_rejects_duplicate_project_ids(self):
        with tempfile.TemporaryDirectory() as temporary:
            state = Path(temporary) / 'projects.json'
            state.write_text(json.dumps({
                'version': quota.STATE_VERSION,
                'projects': {
                    '/workspace/a': {'project_id': quota.FIRST_PROJECT_ID, 'hub_uid': 1000},
                    '/workspace/b': {'project_id': quota.FIRST_PROJECT_ID, 'hub_uid': 1000},
                },
            }), encoding='utf-8')
            with patch.object(quota, 'STATE', state):
                with self.assertRaisesRegex(RuntimeError, 'duplicate project IDs'):
                    quota.load_state()

    def test_normalization_uses_owner_bits_for_sandbox_and_acl_for_hub(self):
        workspace = Path('/workspace/a')
        with patch.object(quota, 'audit_workspace_tree') as audit, \
             patch.object(quota, 'verify_workspace_tree_access') as verify, \
             patch.object(quota, 'run') as run, \
             patch.object(quota.os, 'walk', return_value=[(str(workspace), [], [])]):
            quota.normalize_workspace_access(workspace, 1000)
        audit.assert_called_once_with(workspace)
        verify.assert_called_once_with(workspace)
        self.assertEqual(run.call_args_list, [
            call('setfacl', '-R', '-P', '-b', str(workspace)),
            call('setfacl', '-R', '-P', '-k', str(workspace)),
            call('chown', '-R', '--no-dereference', '65532:65532', str(workspace)),
            call('chmod', '-R', 'u+rwX,go-rwx,a-st', str(workspace)),
            call('setfacl', '-R', '-P', '-m', 'u:1000:rwX', str(workspace)),
            call('setfacl', '-m', 'd:u:1000:rwx', str(workspace)),
        ])


@unittest.skipUnless(os.name == 'posix', 'workspace tree audit requires POSIX inode semantics')
class WorkspaceTreeAuditTests(unittest.TestCase):
    def test_allows_hard_links_contained_in_workspace(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / 'workspace'
            root.mkdir()
            first = root / 'first'
            first.write_text('content', encoding='utf-8')
            os.link(first, root / 'second')
            quota.audit_workspace_tree(root)

    def test_rejects_hard_link_reaching_outside_workspace(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / 'workspace'
            root.mkdir()
            outside = Path(temporary) / 'outside'
            outside.write_text('content', encoding='utf-8')
            os.link(outside, root / 'inside')
            with self.assertRaisesRegex(RuntimeError, 'hard link outside'):
                quota.audit_workspace_tree(root)

    def test_does_not_follow_symbolic_links(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary) / 'workspace'
            root.mkdir()
            outside = Path(temporary) / 'outside'
            outside.mkdir()
            (outside / 'special').write_text('content', encoding='utf-8')
            (root / 'link').symlink_to(outside, target_is_directory=True)
            quota.audit_workspace_tree(root)

    def test_rejects_named_pipes(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            os.mkfifo(root / 'pipe')
            with self.assertRaisesRegex(RuntimeError, 'workspace contains a special file'):
                quota.audit_workspace_tree(root)


if __name__ == '__main__':
    unittest.main()
