#!/usr/bin/env python3
"""Trusted XFS project-quota helper for the Linux beta deployment.

Install root-owned outside any Agent-writable workspace. The Hub invokes:
  synbeat-workspace-quota ensure --path PATH --limit-mb N --run-id ID
"""

import argparse
from collections import Counter
import fcntl
import json
import os
from pathlib import Path
import re
import stat as stat_module
import subprocess
import sys
import tempfile
from typing import Any


MOUNT = Path(os.environ.get('SYNBEAT_WORKSPACE_MOUNT', '/var/lib/synbeat/workspaces'))
ALLOWED_BASES = (MOUNT / 'workspace', MOUNT / 'task-spaces')
STATE = Path('/var/lib/synbeat/workspace-quota-projects.json')
FIRST_PROJECT_ID = 20000  # 10001 is reserved for the manual quota smoke test.
SANDBOX_UID = 65532
SANDBOX_GID = 65532
# The Hub preserves the middle dot used in official assistant names.
SAFE_PATH = re.compile(r'^[\w./ :·\-]+$')
STATE_VERSION = 2


def run(*args: str, stderr_ok: tuple[str, ...] = ()) -> str:
    # Match the known diagnostic in a stable locale.
    env = {**os.environ, 'LC_ALL': 'C'} if stderr_ok else None
    result = subprocess.run(args, text=True, capture_output=True, check=True, env=env)
    unexpected = [line for line in result.stderr.splitlines() if line.strip() and not line.startswith(stderr_ok)]
    if unexpected:
        raise RuntimeError(f'{args[0]} reported: ' + '\n'.join(unexpected))
    return result.stdout


def validate_workspace(raw: str) -> Path:
    candidate = Path(raw)
    if not candidate.is_absolute() or not SAFE_PATH.fullmatch(raw):
        raise ValueError('workspace path must be an absolute path with safe characters')
    try:
        resolved = candidate.resolve(strict=True)
    except FileNotFoundError as exc:
        raise ValueError('workspace directory does not exist') from exc
    if str(resolved) != raw or not resolved.is_dir():
        raise ValueError('workspace path must be an existing directory without symlinks')
    if not any(resolved != base and base in resolved.parents for base in ALLOWED_BASES):
        raise ValueError('workspace path is outside the configured XFS workspace roots')
    current = resolved
    while current != MOUNT:
        if current.is_symlink():
            raise ValueError('workspace path contains a symlink')
        current = current.parent
    return resolved


def check_mount() -> None:
    target = run('findmnt', '--mountpoint', str(MOUNT), '--noheadings', '--output', 'TARGET,FSTYPE').strip().split()
    if target != [str(MOUNT), 'xfs']:
        raise RuntimeError('quota mount is absent or not XFS')
    state = run('xfs_quota', '-x', '-c', 'state', str(MOUNT))
    project = state.split('Project quota state on ', 1)
    if len(project) != 2 or not re.search(r'Accounting:\s+ON\b', project[1]) or not re.search(r'Enforcement:\s+ON\b', project[1]):
        raise RuntimeError('XFS project quota accounting/enforcement is not active')


def reported_hard_limit_kib(report: str, project_id: int) -> int:
    # `quota -p ID` can be empty for an unused project. `report -p` includes
    # projects with a hard limit even when usage is zero (xfsprogs 5.13).
    matches = [line.split() for line in report.splitlines() if re.match(rf'^#{project_id}\s', line)]
    if len(matches) != 1 or len(matches[0]) < 4:
        raise RuntimeError(f'project {project_id} is missing from XFS quota report')
    return int(matches[0][3])


def write_state(mapping: dict[str, dict[str, int]]) -> None:
    with tempfile.NamedTemporaryFile('w', encoding='utf-8', dir=STATE.parent, prefix='.workspace-quota-', delete=False) as temp:
        os.fchmod(temp.fileno(), 0o600)
        json.dump({'version': STATE_VERSION, 'projects': mapping}, temp, sort_keys=True)
        temp.flush()
        os.fsync(temp.fileno())
        temp_name = temp.name
    os.replace(temp_name, STATE)
    directory = os.open(STATE.parent, os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def load_state() -> tuple[dict[str, dict[str, int]], bool]:
    if not STATE.exists():
        return {}, False
    raw: Any = json.loads(STATE.read_text(encoding='utf-8'))
    migrated = False
    if isinstance(raw, dict) and raw.get('version') == STATE_VERSION and isinstance(raw.get('projects'), dict):
        projects = raw['projects']
    elif isinstance(raw, dict) and all(isinstance(key, str) and isinstance(value, int) for key, value in raw.items()):
        # Version 1 stored only path -> project ID. The invoking Hub UID is
        # pinned when this entry is first used by the upgraded helper.
        projects = {key: {'project_id': value} for key, value in raw.items()}
        migrated = True
    else:
        raise RuntimeError('invalid quota project registry')

    mapping: dict[str, dict[str, int]] = {}
    for key, value in projects.items():
        if not isinstance(key, str) or not isinstance(value, dict):
            raise RuntimeError('invalid quota project registry')
        project_id = value.get('project_id')
        hub_uid = value.get('hub_uid')
        if isinstance(project_id, bool) or not isinstance(project_id, int) or not FIRST_PROJECT_ID <= project_id < 2**31:
            raise RuntimeError('invalid quota project registry')
        if hub_uid is not None and (
            isinstance(hub_uid, bool) or not isinstance(hub_uid, int)
            or hub_uid <= 0 or hub_uid == SANDBOX_UID or hub_uid >= 2**32 - 1
        ):
            raise RuntimeError('invalid Hub UID in quota project registry')
        entry = {'project_id': project_id}
        if hub_uid is not None:
            entry['hub_uid'] = hub_uid
        mapping[key] = entry
    project_ids = [entry['project_id'] for entry in mapping.values()]
    if len(set(project_ids)) != len(project_ids):
        raise RuntimeError('duplicate project IDs in quota registry')
    return mapping, migrated


def resolve_hub_uid(explicit_uid: int | None) -> int:
    sudo_uid: int | None = None
    raw_sudo_uid = os.environ.get('SUDO_UID')
    if raw_sudo_uid is not None:
        if not raw_sudo_uid.isdecimal():
            raise RuntimeError('SUDO_UID is invalid')
        sudo_uid = int(raw_sudo_uid)
    if explicit_uid is not None and sudo_uid not in (None, 0) and explicit_uid != sudo_uid:
        raise RuntimeError('--hub-uid does not match the sudo caller')
    hub_uid = sudo_uid if sudo_uid not in (None, 0) else explicit_uid
    if hub_uid is None:
        raise RuntimeError('cannot determine Hub UID; root must supply --hub-uid')
    if hub_uid <= 0 or hub_uid == SANDBOX_UID or hub_uid >= 2**32 - 1:
        raise RuntimeError('Hub UID must be a non-root UID distinct from the sandbox UID')
    return hub_uid


def audit_workspace_tree(path: Path) -> None:
    """Reject entries that would make a privileged recursive chown unsafe."""
    root = path.stat()
    inode_links: Counter[tuple[int, int]] = Counter()
    expected_links: dict[tuple[int, int], int] = {}
    for directory, dirnames, filenames, directory_fd in os.fwalk(path, follow_symlinks=False):
        directory_stat = os.fstat(directory_fd)
        if directory_stat.st_dev != root.st_dev:
            raise RuntimeError(f'workspace contains a nested filesystem: {directory}')
        for name in [*dirnames, *filenames]:
            entry = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
            mode = entry.st_mode
            if stat_module.S_ISLNK(mode):
                continue
            if entry.st_dev != root.st_dev:
                raise RuntimeError(f'workspace entry crosses a filesystem boundary: {Path(directory) / name}')
            if stat_module.S_ISDIR(mode):
                continue
            if not stat_module.S_ISREG(mode):
                raise RuntimeError(f'workspace contains a special file: {Path(directory) / name}')
            inode = (entry.st_dev, entry.st_ino)
            inode_links[inode] += 1
            expected_links[inode] = entry.st_nlink
    for inode, count in inode_links.items():
        if count != expected_links[inode]:
            raise RuntimeError(f'workspace file has a hard link outside the workspace: inode {inode[1]}')


def verify_workspace_tree_access(path: Path) -> None:
    for directory, dirnames, filenames, directory_fd in os.fwalk(path, follow_symlinks=False):
        directory_stat = os.fstat(directory_fd)
        if directory_stat.st_uid != SANDBOX_UID or directory_stat.st_gid != SANDBOX_GID:
            raise RuntimeError(f'workspace directory has the wrong owner: {directory}')
        if directory_stat.st_mode & 0o700 != 0o700 or directory_stat.st_mode & 0o007:
            raise RuntimeError(f'workspace directory has unsafe owner/other mode bits: {directory}')
        for name in [*dirnames, *filenames]:
            entry = os.stat(name, dir_fd=directory_fd, follow_symlinks=False)
            if stat_module.S_ISLNK(entry.st_mode):
                continue
            entry_path = Path(directory) / name
            if entry.st_uid != SANDBOX_UID or entry.st_gid != SANDBOX_GID:
                raise RuntimeError(f'workspace entry has the wrong owner: {entry_path}')
            required = 0o700 if stat_module.S_ISDIR(entry.st_mode) else 0o600
            if entry.st_mode & required != required or entry.st_mode & 0o007:
                raise RuntimeError(f'workspace entry has unsafe owner/other mode bits: {entry_path}')


def normalize_workspace_access(path: Path, hub_uid: int) -> None:
    """Make mode-bit ownership authoritative for runsc; ACL is Hub-only."""
    audit_workspace_tree(path)
    # runsc's gofer path does not reliably honor host POSIX ACLs. The sandbox
    # therefore owns every real entry and receives access through owner bits.
    # GNU -P/--no-dereference options ensure links are never followed.
    run('setfacl', '-R', '-P', '-b', str(path))
    run('setfacl', '-R', '-P', '-k', str(path))
    run('chown', '-R', '--no-dereference', f'{SANDBOX_UID}:{SANDBOX_GID}', str(path))
    run('chmod', '-R', 'u+rwX,go-rwx,a-st', str(path))

    # The host kernel does honor ACLs, so grant only the trusted Hub identity
    # access. Default ACLs let the Hub read files subsequently made by the
    # sandbox; the next ensure pass re-owns any files made by the Hub.
    run('setfacl', '-R', '-P', '-m', f'u:{hub_uid}:rwX', str(path))
    for directory, _, _ in os.walk(path, followlinks=False):
        run('setfacl', '-m', f'd:u:{hub_uid}:rwx', directory)
    verify_workspace_tree_access(path)


def ensure(path: Path, limit_mb: int, hub_uid: int) -> None:
    STATE.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    stat = STATE.parent.stat()
    if stat.st_uid != 0 or stat.st_mode & 0o022:
        raise RuntimeError('quota state directory must be root-owned and not group/world writable')
    with open(str(STATE) + '.lock', 'a+', encoding='utf-8') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        check_mount()
        mapping, migrated = load_state()
        key = str(path)
        entry = mapping.get(key)
        if entry is None:
            project_id = max([FIRST_PROJECT_ID - 1, *(item['project_id'] for item in mapping.values())]) + 1
            if project_id >= 2**31:
                raise RuntimeError('XFS project ID space exhausted')
            entry = {'project_id': project_id, 'hub_uid': hub_uid}
            mapping[key] = entry
            write_state(mapping)  # Reserve durably before touching XFS.
        else:
            project_id = entry['project_id']
            pinned_uid = entry.get('hub_uid')
            if pinned_uid is not None and pinned_uid != hub_uid:
                raise RuntimeError(f'workspace is pinned to Hub UID {pinned_uid}, not {hub_uid}')
            if pinned_uid is None or migrated:
                entry['hub_uid'] = hub_uid
                write_state(mapping)
        # Pass the path through a root-owned projects file. xfs_quota's -c
        # command parser splits on spaces, while Team room names may contain
        # both spaces and Unicode characters.
        with tempfile.NamedTemporaryFile('w', encoding='utf-8', dir=STATE.parent, prefix='.workspace-project-', delete=False) as projects:
            os.fchmod(projects.fileno(), 0o600)
            projects.write(f'{project_id}:{path}\n')
            projects.flush()
            os.fsync(projects.fileno())
            projects_name = projects.name
        try:
            # A successful project setup can report skipped symlinks, e.g. in a venv.
            run(
                'xfs_quota', '-x', '-D', projects_name, '-c', f'project -s {project_id}', str(MOUNT),
                stderr_ok=('xfs_quota: skipping special file ',),
            )
        finally:
            os.unlink(projects_name)
        run('xfs_quota', '-x', '-c', f'limit -p bhard={limit_mb}m {project_id}', str(MOUNT))
        # XFS reports block limits in KiB without -h; verify the applied limit.
        report = run('xfs_quota', '-x', '-c', 'report -p', str(MOUNT))
        if reported_hard_limit_kib(report, project_id) != limit_mb * 1024:
            raise RuntimeError(f'could not verify XFS hard limit for project {project_id}: {report.strip()}')
        normalize_workspace_access(path, hub_uid)
        print(f'project={project_id} path={path} hard_limit_mib={limit_mb} hub_uid={hub_uid} sandbox_uid={SANDBOX_UID}')


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['ensure'])
    parser.add_argument('--path', required=True)
    parser.add_argument('--limit-mb', required=True, type=int)
    parser.add_argument('--run-id', required=True)
    parser.add_argument('--hub-uid', type=int, help='Hub service UID; required only when invoked directly by root')
    args = parser.parse_args()
    if os.geteuid() != 0:
        parser.error('the quota helper must run as root')
    if not 1 <= args.limit_mb <= 1024 * 1024:
        parser.error('--limit-mb must be between 1 and 1048576')
    if not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', args.run_id):
        parser.error('invalid --run-id')
    ensure(validate_workspace(args.path), args.limit_mb, resolve_hub_uid(args.hub_uid))
    return 0


if __name__ == '__main__':
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as exc:
        print(f'quota helper failed: {exc}', file=sys.stderr)
        sys.exit(1)
