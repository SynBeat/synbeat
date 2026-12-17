// PostgreSQL 18. This is the immutable starting schema. Append later changes in migrations.ts.
// Function bodies reference tables created below. Check function definitions normally again after bootstrap.
export const initialSchema: string = String.raw`
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SET LOCAL check_function_bodies = off;

CREATE FUNCTION public.synbeat_ack_file_cleanup(target text, token uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    DECLARE changed INTEGER;
    BEGIN
      UPDATE public.device_file_payloads SET cleaned_at=clock_timestamp(),sweep_after=clock_timestamp()+interval '1 hour',cleanup_token=NULL
        WHERE ref=target AND cleanup_token=token;
      GET DIAGNOSTICS changed=ROW_COUNT;RETURN changed=1;
    END $$;


CREATE FUNCTION public.synbeat_acknowledge_runtime_alert(event bigint) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer; org TEXT:=current_setting('synbeat.organization_id',true);
  BEGIN
    IF NOT public.synbeat_runtime_admin() THEN RETURN false; END IF;
    INSERT INTO public.runtime_alert_acknowledgements(event_id,organization_id,user_id)
      SELECT e.id,e.organization_id,actor
      FROM public.runtime_audit_events e WHERE e.id=event AND e.organization_id=org
        AND e.action IN ('task.failed','task.interrupted') AND e.ts>clock_timestamp()-interval '1 day'
    ON CONFLICT(event_id) DO NOTHING;
    IF FOUND THEN
      INSERT INTO public.runtime_audit_events(organization_id,user_id,action,object_type,object_id)
        VALUES(org,actor,'runtime.alert_acknowledged','runtime_alert',event::text);
      RETURN true;
    END IF;
    RETURN EXISTS(SELECT 1 FROM public.runtime_alert_acknowledgements a WHERE a.event_id=event AND a.organization_id=org);
  END $$;


CREATE FUNCTION public.synbeat_admin_run_page(wanted_space text, wanted_user text, wanted_chat text, wanted_state text, skip_rows integer, from_time timestamp with time zone, until_time timestamp with time zone, target_chat text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE org TEXT:=current_setting('synbeat.organization_id',true); result JSONB;
  BEGIN
    IF NOT public.synbeat_runtime_admin() OR skip_rows IS NULL OR skip_rows<0 THEN RETURN NULL; END IF;
    WITH scoped AS MATERIALIZED (
      SELECT j.id,j.state,j.agent_id,j.workspace_id,j.session_id,j.room_id,j.created_at AS started_at,j.ended_at,j.failure_code,j.failure_message,
        u.username,w.name AS workspace,coalesce(r.name,s.title,j.room_id,j.session_id) AS conversation,
        coalesce(a.name,j.agent_id) AS agent
      FROM public.execution_jobs j
      JOIN public.users u ON u.id=j.user_id
      LEFT JOIN public.workspaces w ON w.organization_id=org AND w.id=j.workspace_id
      LEFT JOIN public.team_rooms r ON r.organization_id=org AND r.id=j.room_id
      LEFT JOIN public.sessions s ON s.organization_id=org AND s.id=j.session_id
      LEFT JOIN public.agents a ON a.organization_id=org AND a.id=j.agent_id WHERE j.organization_id=org
    ), filtered AS (SELECT * FROM scoped WHERE (wanted_space IS NULL OR workspace_id=wanted_space)
      AND (wanted_user IS NULL OR username=wanted_user)
      AND (target_chat IS NULL OR room_id=target_chat OR session_id=target_chat)
      AND (from_time IS NULL OR started_at>=from_time) AND (until_time IS NULL OR started_at<until_time)
      AND (wanted_chat IS NULL OR position(lower(wanted_chat) in lower(coalesce(conversation,'')||' '||id))>0))
    SELECT jsonb_build_object('spaces',(SELECT coalesce(jsonb_agg(to_jsonb(t)),'[]') FROM
      (SELECT DISTINCT workspace_id AS id,coalesce(workspace,workspace_id) AS name FROM scoped ORDER BY name,id) t),
      'users',(SELECT coalesce(jsonb_agg(DISTINCT username ORDER BY username),'[]') FROM scoped),
      'counts',(SELECT coalesce(jsonb_object_agg(state,n),'{}') FROM (SELECT state,count(*) n FROM filtered GROUP BY state) t),
      'items',(SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY started_at DESC,id),'[]') FROM
      (SELECT * FROM filtered WHERE wanted_state IS NULL OR state=wanted_state ORDER BY started_at DESC,id LIMIT 31 OFFSET skip_rows) t)) INTO result;
    RETURN result;
  END $$;


CREATE FUNCTION public.synbeat_admit_official_model() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE g public.execution_grants%ROWTYPE; s public.official_model_settings%ROWTYPE; org_count BIGINT; own_count BIGINT; active_count BIGINT; task_count BIGINT;
  BEGIN
    SELECT * INTO g FROM public.execution_grants WHERE organization_id=nullif(current_setting('synbeat.organization_id',true),'')
      AND user_id=nullif(current_setting('synbeat.user_id',true),'')::integer AND job_id=NEW.job_id AND attempt=NEW.attempt AND status='issued' AND expires_at>clock_timestamp();
    IF NOT FOUND OR g.provider_id<>NEW.provider_id OR g.model<>NEW.model OR g.provider_organization_id<>NEW.funding_organization_id
      OR g.user_id<>NEW.user_id OR g.organization_id<>NEW.organization_id THEN RAISE EXCEPTION 'usage_grant_required' USING ERRCODE='42501'; END IF;
    NEW.official_pool:=false;
    IF NOT EXISTS (SELECT 1 FROM public.official_model_models WHERE organization_id=g.provider_organization_id AND provider_id=g.provider_id) THEN RETURN NEW; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(g.provider_organization_id,1937337958));
    SELECT * INTO s FROM public.official_model_settings WHERE organization_id=g.provider_organization_id;
    IF NOT FOUND OR NOT EXISTS (SELECT 1 FROM public.official_model_models WHERE organization_id=g.provider_organization_id AND provider_id=g.provider_id AND model=g.model)
      THEN RAISE EXCEPTION 'official_model_denied' USING ERRCODE='42501'; END IF;
    PERFORM 1 FROM public.memberships WHERE organization_id=g.provider_organization_id AND user_id=g.user_id AND status='active' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'official_model_denied' USING ERRCODE='42501'; END IF;
    SELECT count(*),count(*) FILTER (WHERE user_id=g.user_id) INTO org_count,own_count FROM public.model_usage
      WHERE official_pool AND funding_organization_id=g.provider_organization_id AND created_at>=(date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
    IF org_count>=s.org_daily_requests OR own_count>=s.user_daily_requests THEN RAISE EXCEPTION 'official_daily_limit' USING ERRCODE='P0001'; END IF;
    SELECT count(*) INTO active_count FROM public.model_usage WHERE official_pool AND funding_organization_id=g.provider_organization_id AND user_id=g.user_id AND status='active';
    IF active_count>=s.concurrent_requests THEN RAISE EXCEPTION 'official_concurrent_limit' USING ERRCODE='P0001'; END IF;
    SELECT count(*) INTO task_count FROM public.model_usage WHERE official_pool AND funding_organization_id=g.provider_organization_id AND user_id=g.user_id AND job_id=g.job_id;
    IF task_count>=s.task_requests THEN RAISE EXCEPTION 'official_task_limit' USING ERRCODE='P0001'; END IF;
    NEW.official_pool:=true;RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_admit_workflow_draft() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE workspace TEXT; s public.official_model_settings%ROWTYPE; org_count BIGINT; own_count BIGINT; active_count BIGINT;
    org TEXT:=nullif(current_setting('synbeat.organization_id',true),''); actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer;
  BEGIN
    IF NEW.organization_id IS DISTINCT FROM org OR NEW.user_id IS DISTINCT FROM actor OR NEW.funding_organization_id IS DISTINCT FROM org
      OR NEW.funding<>'shared' THEN RAISE EXCEPTION 'draft_scope_denied' USING ERRCODE='42501'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(org||':'||actor,1937337960));
    PERFORM public.synbeat_lock_execution_users(ARRAY[actor]);
    SELECT r.workspace_id INTO workspace FROM public.team_rooms r WHERE r.id=NEW.room_id AND r.organization_id=org;
    IF NOT FOUND THEN RAISE EXCEPTION 'draft_room_denied' USING ERRCODE='42501'; END IF;
    PERFORM pg_advisory_xact_lock_shared(hashtextextended(org||':'||workspace,1937337955));
    IF NOT public.synbeat_workspace_access(workspace,'write') OR NOT EXISTS
      (SELECT 1 FROM public.workspaces w WHERE w.id=workspace AND w.status='active')
      THEN RAISE EXCEPTION 'draft_room_denied' USING ERRCODE='42501'; END IF;
    PERFORM 1 FROM public.llm_providers p WHERE p.id=NEW.provider_id AND p.organization_id=org AND p.user_id IS NULL
      AND p.enabled AND p.version=NEW.provider_version AND p.models ? NEW.model AND length(p.base_url)>0
      AND (p.credential IS NOT NULL OR p.kind IN ('ollama','vllm','custom')) FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'draft_provider_denied' USING ERRCODE='42501'; END IF;
    -- Database time and admission locks make these limits apply across API instances.
    NEW.created_at:=clock_timestamp();NEW.deadline_at:=NEW.created_at+interval '70 seconds';NEW.official_pool:=false;
    SELECT count(*) FILTER (WHERE status='active' AND deadline_at>clock_timestamp()),count(*) INTO active_count,own_count
      FROM public.model_usage WHERE purpose='workflow_draft' AND organization_id=org AND user_id=actor
        AND created_at>=clock_timestamp()-interval '1 hour';
    IF active_count>=2 OR own_count>=60 THEN RAISE EXCEPTION 'draft_request_limit' USING ERRCODE='P0001'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.official_model_models WHERE organization_id=org AND provider_id=NEW.provider_id) THEN RETURN NEW; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(org,1937337958));
    SELECT * INTO s FROM public.official_model_settings WHERE organization_id=org;
    IF NOT FOUND OR s.provider_id<>NEW.provider_id OR s.model<>NEW.model OR NOT EXISTS
      (SELECT 1 FROM public.official_model_models WHERE organization_id=org AND provider_id=NEW.provider_id AND model=NEW.model)
      THEN RAISE EXCEPTION 'official_model_denied' USING ERRCODE='42501'; END IF;
    SELECT count(*),count(*) FILTER (WHERE user_id=actor) INTO org_count,own_count FROM public.model_usage
      WHERE official_pool AND funding_organization_id=org AND created_at>=(date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC');
    IF org_count>=s.org_daily_requests OR own_count>=s.user_daily_requests THEN RAISE EXCEPTION 'official_daily_limit' USING ERRCODE='P0001'; END IF;
    SELECT count(*) INTO active_count FROM public.model_usage WHERE official_pool AND funding_organization_id=org AND user_id=actor AND status='active';
    IF active_count>=s.concurrent_requests THEN RAISE EXCEPTION 'official_concurrent_limit' USING ERRCODE='P0001'; END IF;
    NEW.official_pool:=true;RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_agent_source_busy(target text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
    SELECT public.synbeat_managed_source_busy($1) OR EXISTS(SELECT 1 FROM public.native_runtime_tasks
      WHERE organization_id=current_setting('synbeat.organization_id',true) AND user_id=nullif(current_setting('synbeat.user_id',true),'')::integer
      AND agent_id=$1 AND state IN ('queued','running','cancelling','unknown')) OR EXISTS(
      SELECT 1 FROM public.execution_jobs j WHERE j.organization_id=current_setting('synbeat.organization_id',true)
        AND j.agent_owner_user_id=nullif(current_setting('synbeat.user_id',true),'')::integer AND j.agent_id=$1
        AND j.state='interrupted' AND j.authorization_snapshot ? 'deviceNodeId' AND EXISTS(
          SELECT 1 FROM public.execution_attempts a WHERE a.job_id=j.id AND a.started_at IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM public.execution_review_acknowledgements r WHERE r.job_id=a.job_id AND r.attempt=a.attempt)));
  $_$;


CREATE FUNCTION public.synbeat_agent_uses_native(target text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
      SELECT EXISTS(SELECT 1 FROM public.agent_runtime_bindings b WHERE b.agent_id=target
        AND b.organization_id=current_setting('synbeat.organization_id',true) AND b.connection_id IS NOT NULL)
    $$;


CREATE FUNCTION public.synbeat_announcement_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,kind,payload)
      VALUES(NEW.organization_id,NEW.workspace_id,NEW.id,'team.room.changed',
        jsonb_build_object('type','team.room.changed','organization_id',NEW.organization_id,'workspace_id',NEW.workspace_id,'room_id',NEW.id));
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_announcement_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NOT public.synbeat_workspace_access(NEW.workspace_id,'manage')
      OR (NEW.announcement IS NOT NULL AND NEW.announced_by_user_id IS DISTINCT FROM nullif(current_setting('synbeat.user_id',true),'')::integer)
    THEN RAISE EXCEPTION 'Announcement requires room management permission' USING ERRCODE='42501'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_audit_execution_policy() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE event BIGINT;
  BEGIN
    INSERT INTO public.runtime_audit_events(organization_id,user_id,action,object_type,object_id,workspace_id,payload)
      VALUES(NEW.organization_id,nullif(current_setting('synbeat.user_id',true),'')::integer,
        CASE WHEN NEW.workspace_id IS NULL THEN 'organization.policy_updated' ELSE 'workspace.policy_updated' END,
        CASE WHEN NEW.workspace_id IS NULL THEN 'organization' ELSE 'workspace' END,
        coalesce(NEW.workspace_id,NEW.organization_id),NEW.workspace_id,
        jsonb_build_object('max_concurrent_runs',NEW.max_concurrent_runs,'max_run_seconds',NEW.max_run_seconds,
          'max_run_starts_per_minute',NEW.max_run_starts_per_minute)) RETURNING id INTO event;
    INSERT INTO public.runtime_external_events(event_id,organization_id) VALUES(event,NEW.organization_id);
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_cancel_execution_approvals(org text, job text, try_number integer, receipt text, approval text, reason text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
  BEGIN
    IF receipt IS NULL OR receipt !~ '^[a-f0-9]{64}$' OR octet_length(reason)>2048 THEN RETURN false; END IF;
    -- Job first, then approvals, matching decisions and the terminal-state trigger.
    PERFORM 1 FROM public.execution_jobs j JOIN public.execution_attempts a ON a.job_id=j.id
      WHERE j.organization_id=org AND j.id=job AND a.attempt=try_number AND a.lease_token_hash=encode(sha256(convert_to(receipt,'UTF8')),'hex') FOR UPDATE OF j;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE public.execution_approvals SET status='cancelled',decided_at=clock_timestamp(),decision_reason=reason
      WHERE organization_id=org AND job_id=job AND attempt=try_number AND (approval IS NULL OR id=approval) AND status='pending';
    RETURN true;
  END $_$;


CREATE FUNCTION public.synbeat_capture_avatar_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.avatar_data_url IS NOT DISTINCT FROM OLD.avatar_data_url OR NEW.status<>'active' THEN RETURN NEW; END IF;
    INSERT INTO public.hub_event_outbox(organization_id,kind,payload)
      SELECT m.organization_id,'team.avatar.updated',jsonb_build_object('type','team.avatar.updated','organization_id',m.organization_id)
      FROM public.memberships m WHERE m.user_id=NEW.id AND m.status='active';
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_capture_direct_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE t public.direct_threads%ROWTYPE; sender TEXT; recipient TEXT;
  BEGIN
    SELECT * INTO t FROM public.direct_threads WHERE id=NEW.thread_id;
    IF TG_TABLE_NAME='direct_messages' THEN
      SELECT public_id INTO sender FROM public.users WHERE id=NEW.sender_user_id;
      SELECT public_id INTO recipient FROM public.users WHERE id=CASE WHEN NEW.sender_user_id=t.low_user_id THEN t.high_user_id ELSE t.low_user_id END;
      INSERT INTO public.hub_event_outbox(organization_id,direct_thread_id,audience_user_id,kind,payload)
        SELECT t.organization_id,t.id,audience,'team.direct.message',jsonb_build_object('type','team.direct.message','organization_id',t.organization_id,
          'message_id',NEW.id,'sender_user_id',sender,'recipient_user_id',recipient,'client_request_id',NEW.request_id)
        FROM unnest(ARRAY[t.low_user_id,t.high_user_id]) audience;
    ELSE
      INSERT INTO public.hub_event_outbox(organization_id,direct_thread_id,audience_user_id,kind,payload)
        VALUES(t.organization_id,t.id,NEW.user_id,'team.direct.read',jsonb_build_object('type','team.direct.read','organization_id',t.organization_id));
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_capture_execution_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE kind TEXT; job TEXT; approval TEXT; data JSONB;
  BEGIN
    IF TG_TABLE_NAME='execution_jobs' THEN
      IF TG_OP='UPDATE' AND NEW.state=OLD.state AND NEW.attempt=OLD.attempt THEN RETURN NEW; END IF;
      kind:='execution.changed';job:=NEW.id;
      data:=jsonb_build_object('state',NEW.state,'attempt',NEW.attempt);
    ELSE
      IF TG_OP='UPDATE' AND NEW.status=OLD.status THEN RETURN NEW; END IF;
      kind:='approval.changed';job:=NEW.job_id;approval:=NEW.id;
      data:=jsonb_build_object('status',NEW.status,'approval_id',NEW.id);
    END IF;
    INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,audience_user_id,job_id,approval_id,kind,payload)
    VALUES(NEW.organization_id,NEW.workspace_id,NEW.room_id,CASE WHEN NEW.room_id IS NULL THEN NEW.user_id END,job,approval,kind,
      data||jsonb_build_object('type',kind,'organization_id',NEW.organization_id,'room_id',NEW.room_id,
        'job_id',job,'agent_id',NEW.agent_id,'session_id',CASE WHEN NEW.room_id IS NULL THEN NEW.session_id END));
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_capture_hub_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE event_kind TEXT; room TEXT; space TEXT; workflow TEXT; audience INTEGER; data JSONB;
  BEGIN
    IF TG_TABLE_NAME='team_room_messages' THEN
      IF NEW.background_quiet THEN RETURN NEW; END IF;
      SELECT workspace_id INTO space FROM public.team_rooms WHERE id=NEW.room_id;
      room:=NEW.room_id;event_kind:='team.room.message';
      data:=jsonb_build_object('message_id',NEW.id,'sender_type',NEW.sender_type,'sender_user_id',
        CASE WHEN NEW.sender_type='human' THEN (SELECT public_id FROM public.users WHERE id=NEW.sender_user_id) ELSE NULL END);
    ELSE
      workflow:=NEW.workflow_id;space:=NEW.workspace_id;
      SELECT room_id INTO room FROM public.workflow_runs WHERE id=workflow;
      IF TG_TABLE_NAME='work_discussion_messages' THEN
        event_kind:='work_item.message';data:=jsonb_build_object('message_id',NEW.id,'sender_user_id',(SELECT public_id FROM public.users WHERE id=NEW.sender_user_id));
      ELSIF TG_TABLE_NAME='work_discussion_read_cursors' THEN
        IF TG_OP='UPDATE' AND OLD.last_read_sequence>=NEW.last_read_sequence THEN RETURN NEW; END IF;
        event_kind:='work_item.read';audience:=NEW.user_id;data:=jsonb_build_object('last_read_sequence',NEW.last_read_sequence);
      ELSE
        event_kind:='workflow.changed';data:=jsonb_build_object('kind',NEW.kind,'node_id',NEW.node_id);
      END IF;
    END IF;
    INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,workflow_id,audience_user_id,kind,payload)
      VALUES(NEW.organization_id,space,room,workflow,audience,event_kind,
        data||jsonb_build_object('type',event_kind,'organization_id',NEW.organization_id,'room_id',room,'run_id',workflow));
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_capture_membership_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE room TEXT;
  BEGIN
    IF TG_OP='DELETE' THEN
      INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,kind,payload)
        VALUES(OLD.organization_id,OLD.workspace_id,OLD.room_id,'team.room.members.changed',
          jsonb_build_object('type','team.room.members.changed','organization_id',OLD.organization_id,'room_id',OLD.room_id));
      RETURN OLD;
    END IF;
    IF TG_OP='UPDATE' AND (to_jsonb(NEW)-'updated_at') IS NOT DISTINCT FROM (to_jsonb(OLD)-'updated_at') THEN RETURN NEW; END IF;
    IF TG_TABLE_NAME='workspace_members' THEN
      INSERT INTO public.hub_event_outbox(organization_id,workspace_id,audience_user_id,kind,payload)
        VALUES(NEW.organization_id,NEW.workspace_id,NEW.user_id,'workspace.access.changed',
          jsonb_build_object('type','workspace.access.changed','organization_id',NEW.organization_id,'workspace_id',NEW.workspace_id));
      SELECT id INTO room FROM public.team_rooms WHERE organization_id=NEW.organization_id AND workspace_id=NEW.workspace_id;
    ELSE
      room:=NEW.room_id;
    END IF;
    IF room IS NOT NULL THEN
      INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,kind,payload)
        VALUES(NEW.organization_id,NEW.workspace_id,room,'team.room.members.changed',
          jsonb_build_object('type','team.room.members.changed','organization_id',NEW.organization_id,'room_id',room));
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_capture_pin_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE target_room TEXT; org TEXT;
  BEGIN
    IF TG_OP='DELETE' THEN target_room:=OLD.room_id;org:=OLD.organization_id; ELSE target_room:=NEW.room_id;org:=NEW.organization_id; END IF;
    INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,kind,payload)
      SELECT org,r.workspace_id,r.id,'team.room.changed',jsonb_build_object('type','team.room.changed','organization_id',org,'room_id',r.id)
      FROM public.team_rooms r WHERE r.id=target_room AND r.organization_id=org;
    RETURN NULL;
  END $$;


CREATE FUNCTION public.synbeat_capture_released_workspace_files() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF OLD.released_at IS NULL AND NEW.released_at IS NOT NULL AND NEW.access IN('write','shared-write')
      AND NEW.resource_key='workspace:'||NEW.workspace_id THEN
      INSERT INTO public.hub_event_outbox(organization_id,workspace_id,audience_user_id,kind,payload)
        SELECT w.organization_id,w.id,CASE WHEN w.visibility='personal' THEN w.user_id END,'workspace.files.changed',
          jsonb_build_object('type','workspace.files.changed','organization_id',w.organization_id,'workspace_id',w.id)
        FROM public.workspaces w WHERE w.organization_id=NEW.organization_id AND w.id=NEW.workspace_id;
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_capture_room_read_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.last_read_sequence=0 THEN RETURN NEW; END IF;
    IF TG_OP='UPDATE' THEN
      IF NEW.last_read_sequence<=OLD.last_read_sequence THEN RETURN NEW; END IF;
    END IF;
    INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,audience_user_id,kind,payload)
      SELECT NEW.organization_id,r.workspace_id,NEW.room_id,NEW.user_id,'team.room.read',
        jsonb_build_object('type','team.room.read','organization_id',NEW.organization_id,
          'room_id',NEW.room_id,'last_read_sequence',NEW.last_read_sequence)
      FROM public.team_rooms r WHERE r.id=NEW.room_id AND r.organization_id=NEW.organization_id;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_capture_workspace_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF TG_TABLE_NAME='workspaces' THEN
      IF TG_OP='UPDATE' AND (NEW.name,NEW.status) IS NOT DISTINCT FROM (OLD.name,OLD.status) THEN RETURN NEW; END IF;
      INSERT INTO public.hub_event_outbox(organization_id,workspace_id,audience_user_id,kind,payload)
        VALUES(NEW.organization_id,NEW.id,CASE WHEN NEW.visibility='personal' THEN NEW.user_id END,'workspace.changed',
          jsonb_build_object('type','workspace.changed','organization_id',NEW.organization_id,'workspace_id',NEW.id));
    ELSE
      IF TG_OP='UPDATE' AND (NEW.name,NEW.description,NEW.conversation_kind,NEW.steward_agent_id)
        IS NOT DISTINCT FROM (OLD.name,OLD.description,OLD.conversation_kind,OLD.steward_agent_id) THEN RETURN NEW; END IF;
      INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,kind,payload)
        VALUES(NEW.organization_id,NEW.workspace_id,NEW.id,'team.room.changed',
          jsonb_build_object('type','team.room.changed','organization_id',NEW.organization_id,'workspace_id',NEW.workspace_id,'room_id',NEW.id));
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_catalog_actor(org text, publisher integer, visibility text, workspace text, moderate boolean DEFAULT false) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT EXISTS(SELECT 1 FROM public.users u JOIN public.memberships m ON m.user_id=u.id
      WHERE u.id=nullif(current_setting('synbeat.user_id',true),'')::integer AND u.status='active'
        AND m.organization_id=current_setting('synbeat.organization_id',true) AND m.status='active'
        AND ((visibility='public' AND moderate AND u.role='admin') OR
          (org=m.organization_id AND (NOT moderate OR visibility<>'public')
            AND (m.role IN ('owner','admin') OR (NOT moderate AND publisher=u.id))
            AND (visibility<>'workspace' OR public.synbeat_workspace_access(workspace,CASE WHEN moderate THEN 'manage' ELSE 'write' END)))))
  $$;


CREATE FUNCTION public.synbeat_catalog_grant_transition() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.revision<>OLD.revision+1 OR NEW.grant_id=OLD.grant_id THEN
      RAISE EXCEPTION 'Catalog grant revision must rotate' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_catalog_item_transition() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE moderator BOOLEAN;BEGIN
    moderator:=public.synbeat_catalog_actor(OLD.organization_id,OLD.owner_user_id,OLD.scope,OLD.workspace_id,true);
    IF ROW(NEW.id,NEW.organization_id,NEW.owner_user_id,NEW.scope,NEW.workspace_id,NEW.kind,NEW.created_at)
      IS DISTINCT FROM ROW(OLD.id,OLD.organization_id,OLD.owner_user_id,OLD.scope,OLD.workspace_id,OLD.kind,OLD.created_at)
      OR NEW.revision<>OLD.revision+1 OR NEW.grant_epoch<>OLD.grant_epoch+(CASE WHEN NEW.lifecycle_status='suspended' AND OLD.lifecycle_status<>'suspended' THEN 1 ELSE 0 END) OR OLD.lifecycle_status='deleted' THEN RAISE EXCEPTION 'Invalid catalog transition' USING ERRCODE='42501';END IF;
    IF ((OLD.lifecycle_status='suspended' OR NEW.lifecycle_status='suspended') AND NOT moderator)
      OR (NEW.current_version_id IS DISTINCT FROM OLD.current_version_id AND NOT moderator)
      THEN RAISE EXCEPTION 'Catalog moderation required' USING ERRCODE='42501';END IF;
    IF NEW.current_version_id IS DISTINCT FROM OLD.current_version_id OR NEW.lifecycle_status='active' THEN
      IF NOT EXISTS(SELECT 1 FROM public.catalog_versions v WHERE v.id=NEW.current_version_id AND v.item_id=NEW.id AND v.review_status='approved')
        THEN RAISE EXCEPTION 'Approved catalog version required' USING ERRCODE='23514';END IF;
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_catalog_review_transition() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.review_revision<>OLD.review_revision+1 OR NOT
      ((OLD.review_status='pending' AND NEW.review_status IN ('approved','rejected')) OR
       (OLD.review_status='approved' AND NEW.review_status='revoked') OR (OLD.review_status='revoked' AND NEW.review_status='approved'))
      THEN RAISE EXCEPTION 'Invalid catalog review transition' USING ERRCODE='23514';END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_catalog_workspace(workspace text, manage boolean DEFAULT false) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT EXISTS(SELECT 1 FROM public.workspaces w WHERE w.id=workspace AND w.status='active'
      AND w.organization_id=current_setting('synbeat.organization_id',true)
      AND ((w.visibility='personal' AND w.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer)
        OR (w.visibility='members' AND public.synbeat_workspace_access(w.id,CASE WHEN manage THEN 'manage' ELSE 'write' END))))
  $$;


CREATE FUNCTION public.synbeat_change_set_environment_guard() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.released_at IS NULL THEN
      PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id||':'||NEW.resource_key,1937337959));
      IF EXISTS(SELECT 1 FROM public.work_change_sets WHERE organization_id=NEW.organization_id AND 'workspace:'||workspace_id=NEW.resource_key AND status IN('applying','rolling_back'))
        THEN RAISE EXCEPTION 'environment_workspace_busy' USING ERRCODE='P0001';END IF;
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_change_set_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE room TEXT;
  BEGIN
    SELECT room_id INTO room FROM public.workflow_runs WHERE id=NEW.workflow_id;
    INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,workflow_id,kind,payload)
      VALUES(NEW.organization_id,NEW.workspace_id,room,NEW.workflow_id,'change_set.changed',
        jsonb_build_object('type','change_set.changed','organization_id',NEW.organization_id,'room_id',room,'run_id',NEW.workflow_id,'change_set_id',NEW.id,'status',NEW.status));
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_change_set_fence_busy(space text, except_id text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT EXISTS(SELECT 1 FROM public.execution_workspace_fences WHERE organization_id=current_setting('synbeat.organization_id',true)
      AND resource_key='workspace:'||space AND released_at IS NULL) OR
      EXISTS(SELECT 1 FROM public.work_change_sets WHERE organization_id=current_setting('synbeat.organization_id',true)
      AND workspace_id=space AND status IN('applying','rolling_back') AND (except_id IS NULL OR id<>except_id));
  $$;


CREATE FUNCTION public.synbeat_change_set_files_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.status IS DISTINCT FROM OLD.status AND NEW.status IN('merged','rolled_back') THEN
      PERFORM public.synbeat_notify_workspace_files(NEW.workspace_id);
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_change_set_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NOT ((OLD.status='collecting' AND NEW.status='pending_review') OR
      (OLD.status='pending_review' AND NEW.status IN('rejected','applying')) OR
      (OLD.status='applying' AND NEW.status='merged') OR (OLD.status='merged' AND NEW.status='rolling_back') OR
      (OLD.status='rolling_back' AND NEW.status='rolled_back')) THEN RAISE EXCEPTION 'invalid_change_set_transition' USING ERRCODE='23514';END IF;
    NEW.version:=OLD.version+1;NEW.updated_at:=clock_timestamp();
    IF OLD.status='pending_review' THEN
      NEW.reviewed_by:=nullif(current_setting('synbeat.user_id',true),'')::integer;NEW.reviewed_at:=clock_timestamp();
      IF NEW.status='rejected' AND coalesce(length(btrim(NEW.review_reason)),0)=0 THEN RAISE EXCEPTION 'review_reason_required' USING ERRCODE='23514';END IF;
    ELSE NEW.reviewed_by:=OLD.reviewed_by;NEW.reviewed_at:=OLD.reviewed_at;NEW.review_reason:=OLD.review_reason;END IF;
    IF NEW.status='rolling_back' THEN
      IF coalesce(length(btrim(NEW.rollback_reason)),0)=0 THEN RAISE EXCEPTION 'rollback_reason_required' USING ERRCODE='23514';END IF;
      NEW.rolled_back_by:=nullif(current_setting('synbeat.user_id',true),'')::integer;
    ELSE NEW.rolled_back_by:=OLD.rolled_back_by;NEW.rollback_reason:=OLD.rollback_reason;END IF;
    NEW.rolled_back_at:=CASE WHEN NEW.status='rolled_back' THEN clock_timestamp() ELSE OLD.rolled_back_at END;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_change_set_notification() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE notice_kind TEXT; actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer;
  BEGIN
    IF OLD.status=NEW.status THEN RETURN NEW; END IF;
    IF OLD.status='pending_review' THEN
      UPDATE public.notification_inbox SET read_at=clock_timestamp()
        WHERE change_set_id=NEW.id AND change_set_kind='change_set_pending' AND read_at IS NULL;
    END IF;
    notice_kind:=CASE NEW.status WHEN 'pending_review' THEN 'change_set_pending' WHEN 'merged' THEN 'change_set_merged'
      WHEN 'rejected' THEN 'change_set_rejected' WHEN 'rolled_back' THEN 'change_set_rolled_back' END;
    IF notice_kind IS NULL THEN RETURN NEW; END IF;
    INSERT INTO public.notification_inbox(organization_id,room_id,user_id,change_set_id,change_set_kind,change_set_body)
      SELECT NEW.organization_id,w.room_id,u.id,NEW.id,notice_kind,
        left(coalesce(nullif(NEW.summary,''),'成果文件变更')||CASE WHEN NEW.status='rejected' THEN '：'||coalesce(NEW.review_reason,'')
          WHEN NEW.status='rolled_back' THEN '：'||coalesce(NEW.rollback_reason,'') ELSE '' END,500)
      FROM public.workflow_runs w JOIN public.workspace_members wm ON wm.workspace_id=w.workspace_id AND wm.organization_id=w.organization_id
      JOIN public.memberships m ON m.organization_id=wm.organization_id AND m.user_id=wm.user_id JOIN public.users u ON u.id=wm.user_id
      WHERE w.id=NEW.workflow_id AND wm.status='active' AND m.status='active' AND u.status='active' AND wm.membership_version=m.access_version
        AND ((NEW.status='pending_review' AND wm.role<>'viewer') OR
          (NEW.status<>'pending_review' AND u.id IS DISTINCT FROM actor AND
            (u.id IN(NEW.user_id,w.user_id) OR (NEW.status='rolled_back' AND u.id=NEW.reviewed_by))))
      ON CONFLICT(change_set_id,change_set_kind,user_id) DO NOTHING;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_change_set_path_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE parts TEXT[]:=string_to_array(NEW.target_path,'/');
  BEGIN
    IF cardinality(parts)>32 OR position(chr(92) IN NEW.target_path)>0 OR NEW.target_path ~ '[[:cntrl:]:]' OR
      EXISTS(SELECT 1 FROM unnest(parts) p WHERE p IN('','.','..') OR lower(p) IN('.git','.synbeat','.synbeat-task-space.json') OR p ~ '[. ]$') OR
      EXISTS(SELECT 1 FROM public.work_change_set_files f WHERE f.change_set_id=NEW.change_set_id AND
        (left(lower(f.target_path),length(NEW.target_path)+1)=lower(NEW.target_path)||'/' OR left(lower(NEW.target_path),length(f.target_path)+1)=lower(f.target_path)||'/'))
      THEN RAISE EXCEPTION 'invalid_change_set_path' USING ERRCODE='23514';END IF;
    RETURN NEW;
  END $_$;


CREATE FUNCTION public.synbeat_change_set_sealed() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF EXISTS(SELECT 1 FROM public.work_change_sets WHERE id=NEW.id AND status='collecting') OR
      (SELECT count(*) NOT BETWEEN 1 AND 100 OR coalesce(sum(f.base_size),0)>104857600 OR coalesce(sum(d.size),0)>104857600
       FROM public.work_change_set_files f LEFT JOIN public.workflow_delivery_files d ON d.id=f.delivery_file_id WHERE f.change_set_id=NEW.id)
      THEN RAISE EXCEPTION 'invalid_change_set_files' USING ERRCODE='23514';END IF;
    RETURN NULL;
  END $$;


CREATE FUNCTION public.synbeat_check_execution_policy(workspace text, agent text, claim boolean, native_runtime boolean DEFAULT false) RETURNS TABLE(reason text, seconds integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE org TEXT:=current_setting('synbeat.organization_id',true); p RECORD; profile RECORD; cap TEXT; n INTEGER;
  BEGIN
    IF NOT public.synbeat_execution_policy_access(org,workspace,false) THEN RETURN QUERY SELECT 'resource_inaccessible'::TEXT,NULL::INTEGER; RETURN; END IF;
    reason:=NULL;seconds:=NULL;
    IF NOT EXISTS (SELECT 1 FROM public.execution_policies e WHERE e.organization_id=org AND e.workspace_key IN ('',workspace)) THEN
      RETURN NEXT; RETURN;
    END IF;
    SELECT a.harness_kind,a.capabilities INTO profile FROM public.agents a WHERE a.organization_id=org AND a.id=agent;
    IF NOT FOUND THEN RETURN QUERY SELECT 'agent_inaccessible'::TEXT,NULL::INTEGER; RETURN; END IF;
    IF claim AND NOT pg_try_advisory_xact_lock(hashtextextended('execution-policy:'||org,1937337967)) THEN
      RETURN QUERY SELECT 'concurrency_limit'::TEXT,NULL::INTEGER; RETURN;
    END IF;
    FOR p IN SELECT * FROM public.execution_policies e WHERE e.organization_id=org AND e.workspace_key IN ('',workspace) LOOP
      IF cardinality(p.allowed_harnesses)>0 AND NOT ((CASE WHEN native_runtime THEN 'codex' ELSE lower(profile.harness_kind) END)=ANY(p.allowed_harnesses)) THEN
        reason:='harness_not_allowed';RETURN NEXT;RETURN;
      END IF;
      IF cardinality(p.allowed_capabilities)>0 THEN
        FOR cap IN SELECT lower(value) FROM jsonb_array_elements_text(profile.capabilities) LOOP
          IF NOT (cap=ANY(p.allowed_capabilities)) THEN reason:='capability_not_allowed';RETURN NEXT;RETURN; END IF;
        END LOOP;
      END IF;
      seconds:=least(seconds,nullif(p.max_run_seconds,0));
      IF claim AND p.max_concurrent_runs>0 THEN
        SELECT count(*)::integer INTO n FROM public.execution_jobs j WHERE j.organization_id=org
          AND (p.workspace_id IS NULL OR j.workspace_id=p.workspace_id) AND j.state IN ('leased','running','cancel_requested');
        IF n+(SELECT count(*) FROM public.native_runtime_tasks t WHERE t.organization_id=org
          AND (p.workspace_id IS NULL OR t.policy_workspace_id=p.workspace_id) AND t.state IN ('running','cancelling')
          AND t.lease_until>clock_timestamp())>=p.max_concurrent_runs THEN reason:='concurrency_limit';RETURN NEXT;RETURN; END IF;
      END IF;
      IF claim AND p.max_run_starts_per_minute>0 THEN
        SELECT count(*)::integer INTO n FROM public.execution_attempts a JOIN public.execution_jobs j ON j.id=a.job_id
          WHERE a.organization_id=org AND (p.workspace_id IS NULL OR j.workspace_id=p.workspace_id)
          AND a.claimed_at>clock_timestamp()-interval '1 minute';
        IF n+(SELECT count(*) FROM public.native_runtime_tasks t WHERE t.organization_id=org
          AND (p.workspace_id IS NULL OR t.policy_workspace_id=p.workspace_id)
          AND t.policy_started_at>clock_timestamp()-interval '1 minute')>=p.max_run_starts_per_minute THEN reason:='start_rate_limit';RETURN NEXT;RETURN; END IF;
      END IF;
    END LOOP;
    RETURN NEXT;
  END $$;


CREATE FUNCTION public.synbeat_check_official_session_bindings() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NOT EXISTS(SELECT 1 FROM public.official_model_models WHERE organization_id=NEW.organization_id AND provider_id=NEW.provider_id)
      AND EXISTS(SELECT 1 FROM public.session_execution_settings WHERE provider_organization_id=NEW.organization_id AND provider_id=NEW.provider_id)
      THEN RAISE EXCEPTION 'official_provider_already_used' USING ERRCODE='40001'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_claim_environment_recovery(backend_key text, worker text, batch_size integer) RETURNS TABLE(id text, token text, backend_ref text, launch_attempted boolean, creation_confirmed boolean, previous_state text, provider_kind text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE e public.execution_environments%ROWTYPE;receipt TEXT;
  BEGIN
    IF backend_key IS NULL OR octet_length(backend_key) NOT BETWEEN 1 AND 200 OR worker IS NULL OR octet_length(worker) NOT BETWEEN 1 AND 200
      OR batch_size IS NULL OR batch_size<1 OR batch_size>200 THEN RAISE EXCEPTION 'Invalid recovery request' USING ERRCODE='22023'; END IF;
    -- Job cancellation and idle expiry revoke execution authority immediately.
    -- The environment owner still needs its receipt to finish provider cleanup.
    -- A failed cleanup marks the row orphaned with an immediately expired owner.
    FOR e IN SELECT q.* FROM public.execution_environments q WHERE q.provider_key=backend_key AND q.destroyed_at IS NULL
      AND q.owner_expires_at<=clock_timestamp()
      AND (q.state<>'stopping' OR q.updated_at<=clock_timestamp()-interval '60 seconds')
      ORDER BY q.owner_expires_at,q.id LIMIT batch_size FOR UPDATE OF q SKIP LOCKED
    LOOP
      receipt:=encode(sha256(convert_to(gen_random_uuid()::text||gen_random_uuid()::text,'UTF8')),'hex');
      UPDATE public.execution_environments SET worker_id=worker,owner_token_hash=encode(sha256(convert_to(receipt,'UTF8')),'hex'),state='orphaned',
        updated_at=clock_timestamp(),owner_expires_at=clock_timestamp()+interval '60 seconds' WHERE execution_environments.id=e.id;
      id:=e.id;token:=receipt;backend_ref:=e.backend_ref;launch_attempted:=e.launch_attempted;creation_confirmed:=e.creation_confirmed;previous_state:=e.state;provider_kind:=e.provider_kind;RETURN NEXT;
    END LOOP;
  END $$;


CREATE FUNCTION public.synbeat_claim_external_events(batch integer, consumer uuid) RETURNS TABLE(id uuid, lease_token uuid, organization_id text, action text, object_type text, object_id text, actor_user text, payload_json text, attempts integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF batch IS NULL OR batch NOT BETWEEN 1 AND 100 OR consumer IS NULL THEN RAISE EXCEPTION 'Invalid delivery batch' USING ERRCODE='22023'; END IF;
    WITH expired AS (
      SELECT d.id FROM public.runtime_external_events d WHERE d.status='processing' AND d.lease_until<=clock_timestamp()
      ORDER BY d.lease_until,d.id LIMIT batch FOR UPDATE SKIP LOCKED
    )
    UPDATE public.runtime_external_events d SET status=CASE WHEN d.attempts>=10 THEN 'dead_letter' ELSE 'failed' END,
      lease_until=NULL,lease_token=NULL,lease_owner=NULL,last_error='delivery_lease_expired' FROM expired WHERE d.id=expired.id;
    RETURN QUERY WITH candidates AS (
      SELECT d.id FROM public.runtime_external_events d WHERE d.status IN ('pending','failed') AND d.available_at<=clock_timestamp()
      ORDER BY d.available_at,d.id LIMIT batch FOR UPDATE SKIP LOCKED
    ), claimed AS (
      UPDATE public.runtime_external_events d SET status='processing',attempts=d.attempts+1,
        lease_until=clock_timestamp()+interval '30 seconds',lease_token=gen_random_uuid(),lease_owner=consumer
        FROM candidates WHERE d.id=candidates.id RETURNING d.*
    )
    SELECT d.id,d.lease_token,d.organization_id,e.action,e.object_type,e.object_id,u.username,e.payload::text,d.attempts
    FROM claimed d JOIN public.runtime_audit_events e ON e.id=d.event_id JOIN public.users u ON u.id=e.user_id;
  END $$;


CREATE FUNCTION public.synbeat_claim_file_cleanup(batch integer) RETURNS TABLE(ref text, token uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    BEGIN
      IF batch IS NULL OR batch<1 OR batch>100 THEN RAISE EXCEPTION 'Invalid cleanup batch' USING ERRCODE='22023'; END IF;
      WITH expired AS (SELECT r.id FROM public.device_file_requests r WHERE r.state IN ('queued','claimed')
        AND r.expires_at<=clock_timestamp() ORDER BY r.expires_at,r.id LIMIT batch FOR UPDATE SKIP LOCKED)
      UPDATE public.device_file_requests r SET state=CASE WHEN r.state='claimed' AND r.operation IN ('upload','edit') THEN 'unknown' ELSE 'cancelled' END,
        ended_at=clock_timestamp() FROM expired e WHERE r.id=e.id;
      RETURN QUERY WITH selected AS (SELECT p.request_id,p.side FROM public.device_file_payloads p
        WHERE p.sweep_after<=clock_timestamp() AND (p.cleaned_at IS NULL OR p.cleaned_at<p.expires_at+interval '1 day')
        ORDER BY p.sweep_after,p.request_id,p.side LIMIT batch FOR UPDATE SKIP LOCKED)
      UPDATE public.device_file_payloads p SET cleanup_token=gen_random_uuid(),sweep_after=clock_timestamp()+interval '5 minutes'
        FROM selected s WHERE p.request_id=s.request_id AND p.side=s.side RETURNING p.ref,p.cleanup_token;
    END $$;


CREATE FUNCTION public.synbeat_close_execution_approvals() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.state NOT IN ('running','leased') OR NEW.attempt<>OLD.attempt THEN
      UPDATE public.execution_approvals SET status='cancelled',decided_at=clock_timestamp(),decision_reason='execution_ended'
        WHERE job_id=NEW.id AND status='pending' AND (NEW.state NOT IN ('running','leased') OR attempt<>NEW.attempt);
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_close_execution_tools() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.state NOT IN ('running','leased') OR NEW.attempt<>OLD.attempt THEN
      PERFORM public.synbeat_stop_tool_attempt(NEW.id,OLD.attempt,'任务已结束或取消，不会重放工具调用。');
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_cloud_dispatch_scopes(batch_size integer) RETURNS TABLE(organization_id text, user_id integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF batch_size<1 OR batch_size>64 OR batch_size IS NULL THEN RAISE EXCEPTION 'invalid_dispatch_batch'; END IF;
    RETURN QUERY SELECT j.organization_id,j.user_id FROM public.execution_jobs j
      JOIN public.execution_dispatch d ON d.job_id=j.id AND d.kind IN ('private-cloud','room-cloud')
      JOIN public.users u ON u.id=j.user_id AND u.status='active'
      JOIN public.memberships m ON m.organization_id=j.organization_id AND m.user_id=j.user_id AND m.status='active'
      WHERE j.state IN ('queued','retry_wait') AND j.available_at<=clock_timestamp()
        AND NOT EXISTS(SELECT 1 FROM public.execution_jobs busy WHERE busy.organization_id=j.organization_id
          AND busy.concurrency_key=j.concurrency_key AND busy.state IN ('leased','running','cancel_requested'))
      GROUP BY j.organization_id,j.user_id ORDER BY min(j.available_at),min(j.created_at),j.organization_id,j.user_id LIMIT batch_size;
  END $$;


CREATE FUNCTION public.synbeat_configure_official_model(provider text, picked_model text, expected_version integer, per_user integer, per_org integer, concurrency integer, per_task integer, allowed_models text[], max_output_tokens integer) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE org TEXT:=nullif(current_setting('synbeat.organization_id',true),''); actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer;
    current_version INTEGER; requested TEXT[]; m TEXT;
  BEGIN
    PERFORM public.synbeat_lock_execution_users(ARRAY[actor]);
    IF NOT EXISTS (SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
      WHERE m.organization_id=org AND m.user_id=actor AND m.status='active' AND m.role IN ('owner','admin') AND u.status='active')
      THEN RAISE EXCEPTION 'official_admin_required' USING ERRCODE='42501'; END IF;
    IF provider IS NULL OR picked_model IS NULL OR length(provider) NOT BETWEEN 1 AND 200 OR length(picked_model) NOT BETWEEN 1 AND 256
      OR expected_version IS NULL OR expected_version<0 OR expected_version>=2147483647
      OR per_user IS NULL OR per_user NOT BETWEEN 1 AND 100000 OR per_org IS NULL OR per_org NOT BETWEEN 1 AND 100000
      OR concurrency IS NULL OR concurrency NOT BETWEEN 1 AND 32 OR per_task IS NULL OR per_task NOT BETWEEN 1 AND 100000
      OR max_output_tokens IS NULL OR max_output_tokens NOT BETWEEN 1024 AND 32768
      THEN RAISE EXCEPTION 'official_invalid_settings' USING ERRCODE='22023'; END IF;
    IF allowed_models IS NOT NULL THEN
      SELECT array_agg(DISTINCT x ORDER BY x) INTO requested FROM unnest(allowed_models) x;
      IF requested IS NULL OR cardinality(requested) NOT BETWEEN 1 AND 64
        OR NOT (picked_model = ANY(requested))
        OR EXISTS (SELECT 1 FROM unnest(requested) x WHERE x IS NULL OR length(x) NOT BETWEEN 1 AND 256)
        THEN RAISE EXCEPTION 'official_invalid_settings' USING ERRCODE='22023'; END IF;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(org,1937337958));
    SELECT version INTO current_version FROM public.official_model_settings WHERE organization_id=org;
    IF coalesce(current_version,0)<>expected_version THEN RAISE EXCEPTION 'official_version_conflict' USING ERRCODE='40001'; END IF;
    -- Check only credential presence. The tenant role never receives ciphertext or plaintext.
    PERFORM id FROM public.llm_providers WHERE id=provider AND organization_id=org AND user_id IS NULL
      AND enabled AND credential IS NOT NULL AND models ? picked_model
      AND (requested IS NULL OR models ?& requested) FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'official_shared_model_required' USING ERRCODE='22023'; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.official_model_models WHERE organization_id=org AND provider_id=provider)
      AND (EXISTS (SELECT 1 FROM public.agent_model_bindings WHERE provider_organization_id=org AND provider_id=provider)
        OR EXISTS (SELECT 1 FROM public.model_usage WHERE funding_organization_id=org AND provider_id=provider))
      THEN RAISE EXCEPTION 'official_provider_already_used' USING ERRCODE='40001'; END IF;
    IF requested IS NULL THEN
      INSERT INTO public.official_model_models VALUES (org,provider,picked_model) ON CONFLICT DO NOTHING;
    ELSE
      FOREACH m IN ARRAY requested LOOP
        INSERT INTO public.official_model_models VALUES (org,provider,m) ON CONFLICT DO NOTHING;
      END LOOP;
      DELETE FROM public.official_model_models WHERE organization_id=org AND provider_id=provider AND NOT (model = ANY(requested));
    END IF;
    INSERT INTO public.official_model_settings(organization_id,provider_id,model,user_daily_requests,org_daily_requests,concurrent_requests,task_requests,max_output_tokens)
      VALUES (org,provider,picked_model,per_user,per_org,concurrency,per_task,max_output_tokens)
      ON CONFLICT(organization_id) DO UPDATE SET provider_id=EXCLUDED.provider_id,model=EXCLUDED.model,user_daily_requests=EXCLUDED.user_daily_requests,
        org_daily_requests=EXCLUDED.org_daily_requests,concurrent_requests=EXCLUDED.concurrent_requests,task_requests=EXCLUDED.task_requests,
        max_output_tokens=EXCLUDED.max_output_tokens,version=official_model_settings.version+1,updated_at=clock_timestamp();
  END $$;


CREATE FUNCTION public.synbeat_contact_page(before_id bigint, amount integer) RETURNS TABLE(cursor_id text, user_id text, username text, avatar_data_url text, role text, membership_role text, status text, added_at timestamp with time zone)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT c.id::text,u.public_id,u.username,u.avatar_data_url,u.role,m.role,m.status,c.created_at
      FROM public.team_contacts c JOIN public.users u ON u.id=c.contact_user_id
      JOIN public.memberships m ON m.organization_id=c.organization_id AND m.user_id=c.contact_user_id
      JOIN public.users own ON own.id=c.owner_user_id
      JOIN public.memberships om ON om.organization_id=c.organization_id AND om.user_id=c.owner_user_id
      WHERE c.organization_id=current_setting('synbeat.organization_id',true)
        AND c.owner_user_id=nullif(current_setting('synbeat.user_id',true),'')::integer
        AND u.status='active' AND m.status='active' AND own.status='active' AND om.status='active'
        AND (before_id IS NULL OR c.id<before_id) ORDER BY c.id DESC LIMIT greatest(0,least(amount,201))
  $$;


CREATE FUNCTION public.synbeat_control_room_task(target_room text, target_job text, action text, expected_version integer, expected_attempt integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer;
    org TEXT:=nullif(current_setting('synbeat.organization_id',true),''); space TEXT; j public.execution_jobs%ROWTYPE;
  BEGIN
    IF action IS NULL OR action NOT IN ('cancel','review') THEN RAISE EXCEPTION 'invalid_room_control'; END IF;
    PERFORM public.synbeat_lock_execution_users(ARRAY[actor]);
    SELECT r.workspace_id INTO space FROM public.team_rooms r WHERE r.id=target_room AND r.organization_id=org;
    IF space IS NULL THEN RETURN false; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(org||':'||space,1937337955));
    IF NOT public.synbeat_workspace_access(space,'write') THEN RETURN false; END IF;
    SELECT q.* INTO j FROM public.execution_jobs q JOIN public.execution_dispatch d ON d.job_id=q.id AND d.kind='room-cloud'
      WHERE q.id=target_job AND q.room_id=target_room AND q.organization_id=org FOR UPDATE OF q;
    IF NOT FOUND OR (actor<>j.user_id AND actor<>j.agent_owner_user_id AND NOT public.synbeat_workspace_access(space,'manage')) THEN RETURN false; END IF;
    IF action='review' THEN
      IF expected_version IS NULL OR expected_attempt IS NULL OR j.version<>expected_version OR j.attempt<>expected_attempt
        OR j.state NOT IN ('completed','failed','cancelled','interrupted')
        OR EXISTS(SELECT 1 FROM public.execution_environment_bindings b JOIN public.execution_environments e ON e.id=b.environment_id
          WHERE b.job_id=j.id AND e.state<>'destroyed')
        OR NOT EXISTS(SELECT 1 FROM public.execution_tool_calls t WHERE t.job_id=j.id AND t.attempt=expected_attempt
          AND t.modifies AND t.result->>'status'='uncertain') THEN RETURN false; END IF;
      INSERT INTO public.execution_review_acknowledgements(organization_id,user_id,job_id,attempt)
        VALUES(org,j.user_id,j.id,expected_attempt) ON CONFLICT(job_id,attempt) DO NOTHING;
    ELSIF j.state='running' THEN
      UPDATE public.execution_jobs SET state='cancel_requested',version=version+1,updated_at=clock_timestamp() WHERE id=j.id;
    ELSIF j.state IN ('queued','retry_wait','leased') THEN
      UPDATE public.execution_attempts SET state='cancelled',ended_at=clock_timestamp() WHERE job_id=j.id AND ended_at IS NULL;
      UPDATE public.execution_jobs SET state='cancelled',ended_at=clock_timestamp(),lease_owner=NULL,lease_token_hash=NULL,
        lease_expires_at=NULL,version=version+1,updated_at=clock_timestamp() WHERE id=j.id;
    END IF;
    RETURN true;
  END $$;


CREATE FUNCTION public.synbeat_create_work_item() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    INSERT INTO public.work_items(id,organization_id,workspace_id,user_id,workflow_id)
      VALUES(NEW.work_item_id,NEW.organization_id,NEW.workspace_id,NEW.user_id,NEW.id);
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_delegation_delivery_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NOT EXISTS(SELECT 1 FROM public.workflow_nodes n WHERE n.id=NEW.node_id AND n.state='completed' AND n.version=NEW.node_version+1) THEN
      RAISE EXCEPTION 'delegation_delivery_not_committed' USING ERRCODE='23514'; END IF;
    RETURN NULL;
  END $$;


CREATE FUNCTION public.synbeat_delegation_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NOT public.synbeat_delegation_source_active(NEW.node_id,NEW.node_version) OR NOT EXISTS(
      SELECT 1 FROM public.workspace_members m WHERE m.workspace_id=NEW.workspace_id AND m.user_id=NEW.user_id AND m.version=NEW.membership_version) THEN
      RAISE EXCEPTION 'delegation_source_inactive' USING ERRCODE='23514'; END IF;
    IF NEW.target_team_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM public.team_rooms r
      JOIN public.workspaces w ON w.id=r.workspace_id WHERE r.id=NEW.target_team_id AND r.conversation_kind='agent_team'
        AND r.created_by_user_id=NEW.user_id AND w.status='active' AND public.synbeat_workspace_access(w.id,'write')) THEN
      RAISE EXCEPTION 'delegation_team_invalid' USING ERRCODE='23514'; END IF;
    IF TG_OP='INSERT' THEN
      IF NEW.submitted_at IS NOT NULL OR (NEW.target_team_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.sessions s WHERE s.id=NEW.session_id AND s.agent_id=NEW.agent_id
        AND s.closed_at IS NULL AND s.last_sequence=0)) OR EXISTS(SELECT 1 FROM public.execution_jobs j WHERE (j.session_id=NEW.session_id OR j.work_delegation_id=NEW.id))
      THEN RAISE EXCEPTION 'delegation_session_invalid' USING ERRCODE='23514'; END IF;
    ELSE
      IF OLD.submitted_at IS NOT NULL OR NEW.submitted_at IS NULL OR (NEW.target_team_id IS NULL AND NOT EXISTS(SELECT 1 FROM public.sessions s WHERE s.id=NEW.session_id AND s.closed_at IS NULL)) OR
        (to_jsonb(NEW)-'submitted_at'-'delivery_digest') IS DISTINCT FROM (to_jsonb(OLD)-'submitted_at'-'delivery_digest')
      THEN RAISE EXCEPTION 'delegation_immutable' USING ERRCODE='23514'; END IF;
      IF EXISTS(SELECT 1 FROM public.execution_jobs j WHERE (j.session_id=NEW.session_id OR j.work_delegation_id=NEW.id) AND j.state IN ('queued','leased','running','retry_wait','cancel_requested'))
        OR EXISTS(SELECT 1 FROM public.execution_jobs j JOIN public.execution_environment_bindings b ON b.job_id=j.id
          JOIN public.execution_environments e ON e.id=b.environment_id WHERE (j.session_id=NEW.session_id OR j.work_delegation_id=NEW.id) AND e.job_id=j.id AND e.state NOT IN ('idle','destroyed'))
        OR EXISTS(SELECT 1 FROM public.execution_jobs j JOIN public.execution_tool_calls t ON t.job_id=j.id
          WHERE (j.session_id=NEW.session_id OR j.work_delegation_id=NEW.id) AND t.modifies AND (t.state='dispatched' OR t.result->>'status'='uncertain')
            AND NOT EXISTS(SELECT 1 FROM public.execution_review_acknowledgements a WHERE a.job_id=t.job_id AND a.attempt=t.attempt))
      THEN RAISE EXCEPTION 'delegation_execution_unsettled' USING ERRCODE='23514'; END IF;
      NEW.submitted_at=clock_timestamp();
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_delegation_inputs_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE files JSONB; file JSONB; names TEXT[]='{}'; name TEXT; part TEXT; total BIGINT=0;
  BEGIN
    files=NEW.input_snapshot->'files';
    IF files IS NULL THEN RETURN NEW; END IF;
    IF jsonb_typeof(files)<>'array' THEN RAISE EXCEPTION 'invalid_delegation_inputs' USING ERRCODE='23514'; END IF;
    IF jsonb_array_length(files)>100 THEN RAISE EXCEPTION 'too_many_delegation_inputs' USING ERRCODE='23514'; END IF;
    FOR file IN SELECT value FROM jsonb_array_elements(files) LOOP
      IF jsonb_typeof(file)<>'object' OR NOT file ?& ARRAY['name','ref','sha256','size'] OR
        (file-'name'-'ref'-'sha256'-'size')<>'{}'::jsonb OR jsonb_typeof(file->'name')<>'string' OR
        jsonb_typeof(file->'ref')<>'string' OR jsonb_typeof(file->'sha256')<>'string' OR jsonb_typeof(file->'size')<>'number' OR
        (file->>'ref')!~'^work-input/[a-f0-9]{24,64}[.]bin$' OR (file->>'sha256')!~'^[a-f0-9]{64}$' OR
        (file->>'size')!~'^[0-9]{1,8}$' THEN RAISE EXCEPTION 'invalid_delegation_input' USING ERRCODE='23514'; END IF;
      name=file->>'name';
      IF length(name) NOT BETWEEN 1 AND 512 OR position(chr(92) IN name)>0 OR name ~ '[:[:cntrl:]]' OR lower(name)=ANY(names) OR
        (file->>'size')::bigint>20971520 THEN RAISE EXCEPTION 'invalid_delegation_input' USING ERRCODE='23514'; END IF;
      FOREACH part IN ARRAY string_to_array(name,'/') LOOP
        IF part IN ('','.','..') OR part ~ '[. ]$' THEN RAISE EXCEPTION 'invalid_delegation_input_path' USING ERRCODE='23514'; END IF;
      END LOOP;
      IF EXISTS(SELECT 1 FROM unnest(names) n WHERE starts_with(n,lower(name)||'/') OR starts_with(lower(name),n||'/')) THEN
        RAISE EXCEPTION 'conflicting_delegation_input_paths' USING ERRCODE='23514'; END IF;
      names=array_append(names,lower(name));total=total+(file->>'size')::bigint;
    END LOOP;
    IF total>104857600 THEN RAISE EXCEPTION 'delegation_inputs_too_large' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $_$;


CREATE FUNCTION public.synbeat_delegation_session_active(session text) RETURNS boolean
    LANGUAGE sql
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT NOT EXISTS(SELECT 1 FROM public.work_assistant_delegations d WHERE d.session_id=session
      AND (d.submitted_at IS NOT NULL OR NOT public.synbeat_delegation_source_active(d.node_id,d.node_version)
        OR NOT EXISTS(SELECT 1 FROM public.workspace_members m WHERE m.workspace_id=d.workspace_id AND m.user_id=d.user_id AND m.version=d.membership_version)))
  $$;


CREATE FUNCTION public.synbeat_delegation_source_active(node text, activation integer) RETURNS boolean
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE source_workspace TEXT; previous_workspace TEXT; previous_role TEXT; member_role TEXT; allowed BOOLEAN;
  BEGIN
    SELECT n.workspace_id INTO source_workspace FROM public.workflow_nodes n WHERE n.id=node;
    IF source_workspace IS NULL OR NOT public.synbeat_workspace_access(source_workspace,'write') THEN RETURN false; END IF;
    -- Roster RLS requires a verified workspace claim even in a private-session transaction.
    -- Restore the previous claim so batched reads cannot leak one source's roster into another.
    previous_workspace=current_setting('synbeat.workspace_id',true); previous_role=current_setting('synbeat.workspace_role',true);
    SELECT m.role INTO member_role FROM public.workspace_members m WHERE m.workspace_id=source_workspace
      AND m.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer;
    PERFORM set_config('synbeat.workspace_id',source_workspace,true),set_config('synbeat.workspace_role',member_role,true);
    SELECT EXISTS(SELECT 1 FROM public.workflow_nodes n JOIN public.workflow_runs w ON w.id=n.workflow_id
      JOIN public.work_items i ON i.workflow_id=w.id JOIN public.team_rooms r ON r.id=w.room_id
      JOIN public.workspaces space ON space.id=w.workspace_id AND space.status='active'
      JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.assignee_user_id
      JOIN public.memberships creator ON creator.organization_id=w.organization_id AND creator.user_id=w.user_id
      JOIN public.users u ON u.id=w.user_id
      WHERE n.id=node AND n.version=activation AND n.assignee_user_id=nullif(current_setting('synbeat.user_id',true),'')::integer
        AND n.state='ready' AND w.state='running' AND i.archived_at IS NULL
        AND coalesce(n.deadline_at>clock_timestamp(),true) AND public.synbeat_workspace_access(n.workspace_id,'write')
        AND m.status='active' AND creator.status='active' AND creator.access_version=w.membership_version AND u.status='active'
        AND EXISTS(SELECT 1 FROM public.workspace_members wm WHERE wm.workspace_id=w.workspace_id AND wm.user_id=w.user_id
          AND wm.status='active' AND wm.role<>'viewer' AND wm.membership_version=creator.access_version)
        AND EXISTS(SELECT 1 FROM jsonb_each(w.authorizations->'humans') h WHERE (h.value->>'id')::integer=n.assignee_user_id AND (h.value->>'epoch')::integer=m.access_version)
        AND EXISTS(SELECT 1 FROM jsonb_array_elements(w.graph->'stations') s WHERE s->>'id'=n.station_id AND s->>'type'='human_task')
        AND NOT EXISTS(SELECT 1 FROM public.workflow_nodes newer WHERE newer.workflow_id=n.workflow_id AND newer.station_id=n.station_id AND newer.round>n.round)) INTO allowed;
    PERFORM set_config('synbeat.workspace_id',coalesce(previous_workspace,''),true),set_config('synbeat.workspace_role',coalesce(previous_role,''),true);
    RETURN allowed;
  END
  $$;


CREATE FUNCTION public.synbeat_delete_archived_room(target text, expected integer) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE org TEXT:=current_setting('synbeat.organization_id',true); space TEXT;
  BEGIN
    SELECT workspace_id INTO space FROM public.team_rooms WHERE organization_id=org AND id=target;
    IF space IS NULL THEN RETURN false; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(org||':'||space,1937337955));
    IF NOT public.synbeat_workspace_access(space,'manage') OR NOT EXISTS (
      SELECT 1 FROM public.workspaces WHERE organization_id=org AND id=space AND status='archived' AND version=expected
    ) THEN RETURN false; END IF;
    UPDATE public.team_rooms SET archive_deleted_at=clock_timestamp() WHERE organization_id=org AND id=target
      AND archive_deleted_at IS NULL AND (conversation_kind='collaboration' OR created_by_user_id=nullif(current_setting('synbeat.user_id',true),'')::integer);
    RETURN FOUND;
  END $$;


CREATE FUNCTION public.synbeat_device_catalog_immutable() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF OLD.device_catalog IS NOT NULL AND NEW.device_catalog IS DISTINCT FROM OLD.device_catalog THEN
      RAISE EXCEPTION 'immutable_device_catalog_snapshot';
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_direct_access(org text, lo integer, hi integer) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT org=current_setting('synbeat.organization_id',true)
      AND nullif(current_setting('synbeat.user_id',true),'')::integer IN(lo,hi)
      AND (SELECT count(*) FROM public.memberships m JOIN public.users u ON u.id=m.user_id
        WHERE m.organization_id=org AND m.user_id IN(lo,hi) AND m.status='active' AND u.status='active')=2
  $$;


CREATE FUNCTION public.synbeat_direct_inbox_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    INSERT INTO public.notification_inbox(organization_id,thread_id,message_id,user_id)
      SELECT NEW.organization_id,NEW.thread_id,NEW.id,CASE WHEN t.low_user_id=NEW.sender_user_id THEN t.high_user_id ELSE t.low_user_id END
      FROM public.direct_threads t WHERE t.id=NEW.thread_id;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_discussion_notification() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    INSERT INTO public.notification_inbox(organization_id,room_id,user_id,discussion_message_id)
      SELECT NEW.organization_id,w.room_id,u.id,NEW.id FROM public.workflow_runs w
      JOIN public.workspace_members wm ON wm.workspace_id=w.workspace_id AND wm.organization_id=w.organization_id
      JOIN public.memberships m ON m.organization_id=wm.organization_id AND m.user_id=wm.user_id
      JOIN public.users u ON u.id=wm.user_id
      WHERE w.id=NEW.workflow_id AND wm.status='active' AND m.status='active' AND u.status='active'
        AND wm.membership_version=m.access_version AND u.id<>NEW.sender_user_id
      ON CONFLICT(discussion_message_id,user_id) DO NOTHING;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_discussion_read_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.last_read_sequence>(SELECT coalesce(max(sequence),0) FROM public.work_discussion_messages WHERE workflow_id=NEW.workflow_id) THEN
      RAISE EXCEPTION 'invalid_discussion_cursor' USING ERRCODE='23514';
    END IF;
    IF TG_OP='UPDATE' THEN NEW.last_read_sequence:=greatest(OLD.last_read_sequence,NEW.last_read_sequence); END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_discussion_sequence() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended(NEW.organization_id||':'||NEW.workspace_id,1937337955));
    SELECT coalesce(max(sequence),0)+1 INTO NEW.sequence FROM public.work_discussion_messages WHERE workflow_id=NEW.workflow_id;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_environment_transition(target text, receipt text, action text, backend text, reason text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE e public.execution_environments%ROWTYPE; live BOOLEAN;
  BEGIN
    IF receipt IS NULL OR receipt !~ '^[a-f0-9]{64}$' OR (reason IS NOT NULL AND reason !~ '^[a-z][a-z0-9_]{0,79}$')
      OR (backend IS NOT NULL AND octet_length(backend) NOT BETWEEN 1 AND 2048) THEN RETURN false; END IF;
    -- The original create receipt may report a late handle after recovery takes
    -- ownership. It cannot reactivate, stop, release or renew the environment.
    SELECT * INTO e FROM public.execution_environments WHERE id=target AND (owner_token_hash=encode(sha256(convert_to(receipt,'UTF8')),'hex')
      OR (action IN ('observed','created') AND creation_token_hash=encode(sha256(convert_to(receipt,'UTF8')),'hex'))) FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    IF e.state='destroyed' THEN RETURN action IN ('destroyed','creation_rejected'); END IF;
    IF action IN ('starting','running','heartbeat','awaiting_approval','approval_finished') THEN
      SELECT EXISTS (SELECT 1 FROM public.execution_jobs j JOIN public.memberships m ON m.organization_id=j.organization_id AND m.user_id=j.user_id
        JOIN public.users u ON u.id=m.user_id WHERE j.id=e.job_id AND j.attempt=e.attempt AND j.state='running' AND j.lease_expires_at>clock_timestamp()
          AND m.status='active' AND m.access_version=j.membership_version AND u.status='active') INTO live;
      IF NOT live OR e.owner_expires_at<=clock_timestamp() OR e.expires_at<=clock_timestamp() THEN RETURN false; END IF;
    END IF;
    IF action='starting' AND e.state='reserved' THEN
      UPDATE public.execution_environments SET state='starting',launch_attempted=true,updated_at=clock_timestamp() WHERE id=target;
    ELSIF action IN ('observed','created') AND backend IS NOT NULL AND (e.backend_ref IS NULL OR e.backend_ref=backend OR NOT e.creation_confirmed) THEN
      UPDATE public.execution_environments SET backend_ref=backend,creation_confirmed=creation_confirmed OR action='created',updated_at=clock_timestamp() WHERE id=target;
    ELSIF action='running' AND e.state='starting' AND e.creation_confirmed THEN
      UPDATE public.execution_environments SET state='running',updated_at=clock_timestamp(),owner_expires_at=clock_timestamp()+interval '60 seconds' WHERE id=target;
    ELSIF action IN ('heartbeat','awaiting_approval','approval_finished') AND e.state IN ('running','awaiting_approval') THEN
      UPDATE public.execution_environments SET state=CASE action WHEN 'awaiting_approval' THEN 'awaiting_approval' WHEN 'approval_finished' THEN 'running' ELSE state END,
        updated_at=clock_timestamp(),owner_expires_at=clock_timestamp()+interval '60 seconds' WHERE id=target;
    ELSIF action='stopping' THEN
      UPDATE public.execution_environments SET state='stopping',failure_code=reason,updated_at=clock_timestamp() WHERE id=target;
    ELSIF action='orphaned' THEN
      UPDATE public.execution_environments SET state='orphaned',failure_code=reason,updated_at=clock_timestamp(),owner_expires_at=clock_timestamp() WHERE id=target;
    -- Only the original, still-current owner may attest pre-create rejection.
    -- Empty lookup results and recovery receipts are not this proof.
    ELSIF action='creation_rejected' AND e.owner_token_hash=e.creation_token_hash
      AND e.state IN ('starting','stopping','orphaned') AND e.launch_attempted
      AND NOT e.creation_confirmed AND e.backend_ref IS NULL AND backend IS NULL THEN
      UPDATE public.execution_environments SET state='destroyed',failure_code='preflight_failed',updated_at=clock_timestamp(),destroyed_at=clock_timestamp() WHERE id=target;
      UPDATE public.execution_workspace_fences SET released_at=clock_timestamp() WHERE environment_id=target AND released_at IS NULL;
    ELSIF action='destroyed' AND (e.creation_confirmed OR NOT e.launch_attempted) THEN
      UPDATE public.execution_environments SET state='destroyed',failure_code=reason,updated_at=clock_timestamp(),destroyed_at=clock_timestamp() WHERE id=target;
      UPDATE public.execution_workspace_fences SET released_at=clock_timestamp() WHERE environment_id=target AND released_at IS NULL;
    ELSE RETURN false;
    END IF;
    RETURN true;
  END $_$;


CREATE FUNCTION public.synbeat_execution_authority_version() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF TG_OP='INSERT' OR NEW.consent_id IS DISTINCT FROM OLD.consent_id THEN NEW.authority_version=NEW.version;
    ELSE NEW.authority_version=OLD.authority_version; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_execution_busy(target_key text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT EXISTS(SELECT 1 FROM public.execution_jobs j WHERE organization_id=nullif(current_setting('synbeat.organization_id',true),'')
      AND concurrency_key=target_key AND (state IN ('leased','running','cancel_requested') OR
        (state='interrupted' AND authorization_snapshot ? 'deviceNodeId' AND EXISTS(
          SELECT 1 FROM public.execution_attempts a WHERE a.job_id=j.id AND a.started_at IS NOT NULL
          AND NOT EXISTS(SELECT 1 FROM public.execution_review_acknowledgements r WHERE r.job_id=a.job_id AND r.attempt=a.attempt)))));
  $$;


CREATE FUNCTION public.synbeat_execution_files_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE file JSONB; names TEXT[]='{}'; name TEXT; part TEXT; total BIGINT=0;
  BEGIN
    IF TG_OP='UPDATE' AND OLD.delivery_files<>'[]'::jsonb AND (OLD.delivery_files IS DISTINCT FROM NEW.delivery_files
      OR OLD.result_hash IS DISTINCT FROM NEW.result_hash OR OLD.attempt<>NEW.attempt OR OLD.state<>NEW.state
      OR OLD.published_room_message_id IS DISTINCT FROM NEW.published_room_message_id)
    THEN RAISE EXCEPTION 'immutable_execution_files' USING ERRCODE='23514'; END IF;
    IF TG_OP='UPDATE' AND OLD.delivery_files=NEW.delivery_files THEN RETURN NEW; END IF;
    IF NEW.delivery_files='[]'::jsonb THEN RETURN NEW; END IF;
    IF TG_OP<>'UPDATE' OR OLD.state<>'running' OR NEW.state<>'completed' OR NEW.result_hash IS NULL OR NEW.published_room_message_id IS NULL
      OR OLD.lease_expires_at<=clock_timestamp() OR NEW.attempt<>OLD.attempt
      OR NOT EXISTS(SELECT 1 FROM public.workflow_nodes n JOIN public.workflow_runs w ON w.id=n.workflow_id
        WHERE w.organization_id=NEW.organization_id AND w.workspace_id=NEW.workspace_id AND w.room_id=NEW.room_id AND w.user_id=NEW.user_id
          AND w.state IN ('running','paused') AND n.state='running' AND (n.deadline_at IS NULL OR n.deadline_at>clock_timestamp())
          AND (n.job_id=NEW.id OR n.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=NEW.id)))
    THEN RAISE EXCEPTION 'execution_files_without_active_workflow' USING ERRCODE='23514'; END IF;
    IF jsonb_typeof(NEW.delivery_files)<>'array' THEN RAISE EXCEPTION 'invalid_execution_files' USING ERRCODE='23514'; END IF;
    IF jsonb_array_length(NEW.delivery_files)>100 THEN RAISE EXCEPTION 'too_many_execution_files' USING ERRCODE='23514'; END IF;
    FOR file IN SELECT value FROM jsonb_array_elements(NEW.delivery_files) LOOP
      IF jsonb_typeof(file)<>'object' OR NOT file ?& ARRAY['name','ref','sha256','size'] OR
        (file-'name'-'ref'-'sha256'-'size')<>'{}'::jsonb OR jsonb_typeof(file->'name')<>'string' OR
        jsonb_typeof(file->'ref')<>'string' OR jsonb_typeof(file->'sha256')<>'string' OR jsonb_typeof(file->'size')<>'number' OR
        (file->>'ref')!~'^work-delivery/[a-f0-9]{24,64}[.]bin$' OR (file->>'sha256')!~'^[a-f0-9]{64}$' OR
        (file->>'size')!~'^[0-9]{1,8}$' THEN RAISE EXCEPTION 'invalid_execution_file' USING ERRCODE='23514'; END IF;
      name=file->>'name';
      IF length(name) NOT BETWEEN 1 AND 512 OR position(chr(92) IN name)>0 OR name ~ '[:[:cntrl:]]' OR lower(name)=ANY(names) OR
        (file->>'size')::bigint>20971520 THEN RAISE EXCEPTION 'invalid_execution_file' USING ERRCODE='23514'; END IF;
      FOREACH part IN ARRAY string_to_array(name,'/') LOOP
        IF part IN ('','.','..') OR part ~ '[. ]$' THEN RAISE EXCEPTION 'invalid_execution_file_path' USING ERRCODE='23514'; END IF;
      END LOOP;
      IF EXISTS(SELECT 1 FROM unnest(names) n WHERE starts_with(n,lower(name)||'/') OR starts_with(lower(name),n||'/')) THEN
        RAISE EXCEPTION 'conflicting_execution_file_paths' USING ERRCODE='23514'; END IF;
      names=array_append(names,lower(name));total=total+(file->>'size')::bigint;
    END LOOP;
    IF total>104857600 THEN RAISE EXCEPTION 'execution_files_too_large' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $_$;


CREATE FUNCTION public.synbeat_execution_grant_actor(org text, job text, try_number integer, digest text) RETURNS integer
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT g.user_id FROM public.execution_grants g JOIN public.execution_jobs j
      ON j.organization_id=g.organization_id AND j.user_id=g.user_id AND j.id=g.job_id
      WHERE g.organization_id=org AND g.job_id=job AND g.attempt=try_number
        AND g.status='issued'
        AND ((g.payload_digest=digest AND g.issued_at<=statement_timestamp() AND g.expires_at>statement_timestamp())
          OR (g.previous_payload_digest=digest AND g.previous_expires_at>statement_timestamp()))
        AND j.attempt=g.attempt AND j.state='running' AND j.lease_expires_at>statement_timestamp()
        AND EXISTS (SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
          WHERE m.organization_id=j.organization_id AND m.user_id=j.user_id AND m.status='active'
            AND m.access_version=j.membership_version AND u.status='active');
  $$;


CREATE FUNCTION public.synbeat_execution_policy_access(org text, workspace text, write boolean) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT org=current_setting('synbeat.organization_id',true)
      AND EXISTS(SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
        WHERE m.organization_id=org AND m.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer
          AND m.status='active' AND u.status='active')
      AND CASE WHEN workspace IS NULL THEN NOT write OR public.synbeat_runtime_admin()
        ELSE EXISTS(SELECT 1 FROM public.workspaces w WHERE w.organization_id=org AND w.id=workspace
          AND (NOT write OR w.status='active') AND (
            w.visibility='personal' AND w.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer
            OR w.visibility='members' AND public.synbeat_workspace_access(w.id,CASE WHEN write THEN 'manage' ELSE 'read' END))) END;
  $$;


CREATE FUNCTION public.synbeat_expire_execution_approvals(batch_size integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE changed INTEGER;
  BEGIN
    IF batch_size IS NULL OR batch_size<1 OR batch_size>200 THEN RAISE EXCEPTION 'Invalid recovery batch' USING ERRCODE='22023'; END IF;
    WITH stale AS (SELECT a.id,CASE WHEN a.expires_at<=clock_timestamp() THEN 'timed_out' ELSE 'cancelled' END AS next_status
      FROM public.execution_approvals a JOIN public.execution_jobs j ON j.id=a.job_id
      WHERE a.status='pending' AND (a.expires_at<=clock_timestamp() OR j.state<>'running' OR j.attempt<>a.attempt OR j.lease_expires_at<=clock_timestamp()
        OR NOT EXISTS (SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id WHERE m.organization_id=j.organization_id
          AND m.user_id=j.user_id AND m.status='active' AND u.status='active' AND m.access_version=j.membership_version))
      ORDER BY a.expires_at,a.id LIMIT batch_size FOR UPDATE OF a SKIP LOCKED)
    UPDATE public.execution_approvals a SET status=stale.next_status,decided_at=clock_timestamp(),decision_reason='approval_expired'
      FROM stale WHERE a.id=stale.id;
    GET DIAGNOSTICS changed=ROW_COUNT; RETURN changed;
  END $$;


CREATE FUNCTION public.synbeat_extend_cloud_command() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    UPDATE public.execution_tool_calls SET deadline_at=NEW.expires_at
      WHERE job_id=NEW.job_id AND attempt=NEW.attempt AND state='dispatched'
        AND deadline_at=OLD.expires_at AND deadline_at>clock_timestamp()
        AND call#>>'{operation,operation}'='command' AND call#>>'{operation,scope}'='workspace'
        AND call->'scope'=NEW.payload#>'{toolExecution,scope}';
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_finish_external_event(delivery uuid, receipt uuid, success boolean) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    UPDATE public.runtime_external_events d SET
      status=CASE WHEN success THEN 'delivered' WHEN d.attempts>=10 THEN 'dead_letter' ELSE 'failed' END,
      available_at=clock_timestamp()+power(2,least(d.attempts-1,8))*interval '1 second',
      lease_token=NULL,lease_owner=NULL,lease_until=NULL,delivered_at=CASE WHEN success THEN clock_timestamp() END,
      last_error=CASE WHEN NOT success THEN 'delivery_failed' END
      WHERE d.id=delivery AND d.lease_token=receipt AND d.status='processing' AND d.lease_until>clock_timestamp() AND success IS NOT NULL;
    RETURN FOUND;
  END $$;


CREATE FUNCTION public.synbeat_finish_model_usage(usage_id text, receipt text, final_status text, counts bigint[], upstream_model text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE r public.model_usage%ROWTYPE; outcome TEXT;
  BEGIN
    IF receipt IS NULL OR receipt !~ '^[a-f0-9]{64}$' OR final_status IS NULL OR final_status NOT IN ('completed','failed','cancelled','interrupted')
      OR counts IS NULL OR cardinality(counts)<>4 OR array_ndims(counts)<>1 OR array_lower(counts,1)<>1
      OR EXISTS (SELECT 1 FROM unnest(counts) n WHERE n<0 OR n>9007199254740991)
      OR length(upstream_model)>256 THEN RAISE EXCEPTION 'Invalid usage completion' USING ERRCODE='22023'; END IF;
    SELECT * INTO r FROM public.model_usage WHERE id=usage_id AND completion_token_hash=encode(sha256(convert_to(receipt,'UTF8')),'hex') FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    outcome:=encode(sha256(convert_to(jsonb_build_array(final_status,counts,upstream_model)::text,'UTF8')),'hex');
    IF r.status<>'active' AND NOT (r.status='interrupted' AND r.result_hash IS NULL) THEN RETURN r.result_hash=outcome; END IF;
    UPDATE public.model_usage SET status=CASE WHEN r.status='active' THEN final_status ELSE r.status END,
      input_tokens=counts[1],output_tokens=counts[2],cache_read_tokens=counts[3],cache_write_tokens=counts[4],
      reported_model=upstream_model,result_hash=outcome,completed_at=coalesce(completed_at,clock_timestamp()) WHERE id=r.id;
    RETURN true;
  END $_$;


CREATE FUNCTION public.synbeat_finish_tool_call(job text, try_number integer, call_id text, receipt text, reply jsonb, reason text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE c public.execution_tool_calls%ROWTYPE;j public.execution_jobs%ROWTYPE;g public.execution_tool_grants%ROWTYPE;live BOOLEAN;answer JSONB;
  BEGIN
    IF receipt IS NULL OR receipt !~ '^[a-f0-9]{64}$' OR octet_length(coalesce(reason,''))>8192 THEN RETURN NULL; END IF;
    -- Job -> grant -> call is shared by dispatch, cancellation and recovery.
    SELECT * INTO j FROM public.execution_jobs WHERE id=job FOR UPDATE;
    SELECT * INTO g FROM public.execution_tool_grants WHERE job_id=job AND attempt=try_number FOR UPDATE;
    SELECT * INTO c FROM public.execution_tool_calls WHERE job_id=job AND attempt=try_number AND id=call_id
      AND receipt_hash=encode(sha256(convert_to(receipt,'UTF8')),'hex') FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF reply IS NOT NULL THEN
      IF jsonb_typeof(reply)<>'object' OR octet_length(reply::text)>6500000 OR reply->>'id' IS DISTINCT FROM c.id
        OR reply->>'digest' IS DISTINCT FROM c.call_digest OR reply->>'version' IS DISTINCT FROM '1'
        OR reply->>'status' NOT IN ('completed','denied','uncertain') OR reply->>'status' IS NULL
        OR (reply->>'status'='completed' AND (jsonb_typeof(reply->'output') IS DISTINCT FROM 'string' OR reply ? 'error'))
        OR (reply->>'status'<>'completed' AND (jsonb_typeof(reply->'error') IS DISTINCT FROM 'string' OR reply ? 'output'))
        OR (c.dispatched_at IS NULL AND reply->>'status'<>'denied') THEN RETURN NULL; END IF;
      IF c.provider_result IS NOT NULL AND c.provider_result<>reply THEN RETURN NULL; END IF;
      UPDATE public.execution_tool_calls SET provider_result=reply WHERE job_id=job AND attempt=try_number AND id=call_id;
    END IF;
    IF c.result IS NOT NULL THEN RETURN c.result; END IF;
    live:=j.state='running' AND j.attempt=try_number AND j.lease_expires_at>clock_timestamp() AND g.status='issued'
      AND g.expires_at>clock_timestamp() AND c.deadline_at>clock_timestamp()
      AND EXISTS(SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id WHERE m.organization_id=j.organization_id
        AND m.user_id=j.user_id AND m.status='active' AND m.access_version=j.membership_version AND u.status='active');
    answer:=CASE WHEN reply IS NOT NULL AND live THEN reply ELSE jsonb_build_object('version',1,'id',c.id,'digest',c.call_digest,
      'status',CASE WHEN c.state='dispatched' AND c.modifies THEN 'uncertain' ELSE 'denied' END,
      'error',coalesce(nullif(reason,''),'工具调用已中断，不会自动重放；请检查可能已经发生的修改。')) END;
    UPDATE public.execution_tool_calls SET state='done',result=answer,finished_at=clock_timestamp() WHERE job_id=job AND attempt=try_number AND id=call_id;
    IF c.modifies AND answer->>'status'='uncertain' THEN
      UPDATE public.execution_tool_grants SET status='review' WHERE job_id=job AND attempt=try_number AND status='issued';
    END IF;
    RETURN answer;
  END $_$;


CREATE FUNCTION public.synbeat_guard_device_execution_selection() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE s public.session_execution_settings%ROWTYPE; g public.device_workspace_grants%ROWTYPE;
  BEGIN
    PERFORM pg_advisory_xact_lock_shared(hashtextextended(NEW.organization_id||':'||NEW.agent_id,1937337964));
    IF NEW.session_id IS NOT NULL THEN
      PERFORM 1 FROM public.sessions WHERE id=NEW.session_id FOR SHARE;
      SELECT * INTO s FROM public.session_execution_settings WHERE session_id=NEW.session_id;
    END IF;
    IF s.device_grant_id IS NOT NULL THEN
      SELECT * INTO g FROM public.device_workspace_grants WHERE id=s.device_grant_id;
      IF NOT s.enabled OR g.id IS NULL OR NEW.max_attempts<>1 OR
        NEW.authorization_snapshot->>'deviceNodeId' IS DISTINCT FROM g.node_id OR
        NEW.authorization_snapshot->>'deviceEpoch' IS DISTINCT FROM s.device_node_epoch::text OR
        NEW.authorization_snapshot->>'deviceGrantId' IS DISTINCT FROM s.device_grant_id OR
        NEW.authorization_snapshot->>'deviceGrantVersion' IS DISTINCT FROM s.device_grant_version::text OR
        NEW.authorization_snapshot->>'deviceGrantToken' IS DISTINCT FROM s.device_grant_token::text OR
        NEW.authorization_snapshot->>'deviceWorkspaceRef' IS DISTINCT FROM g.workspace_ref OR
        NEW.authorization_snapshot->>'deviceMode' IS DISTINCT FROM s.device_mode OR
        NEW.concurrency_key IS DISTINCT FROM 'device:'||g.node_id||':'||g.workspace_ref
        THEN RAISE EXCEPTION 'device_execution_selection_mismatch' USING ERRCODE='23514'; END IF;
    ELSIF NEW.authorization_snapshot ? 'deviceNodeId' THEN
      RAISE EXCEPTION 'device_execution_selection_missing' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_execution_target() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF TG_OP='UPDATE' AND
      (NEW.id,NEW.organization_id,NEW.user_id,NEW.agent_owner_user_id,NEW.session_id,NEW.room_id,NEW.agent_id,NEW.workspace_id)
        IS DISTINCT FROM
      (OLD.id,OLD.organization_id,OLD.user_id,OLD.agent_owner_user_id,OLD.session_id,OLD.room_id,OLD.agent_id,OLD.workspace_id)
      THEN RAISE EXCEPTION 'execution_target_is_immutable' USING ERRCODE='23503'; END IF;
    IF TG_OP='INSERT' AND NEW.session_id IS NOT NULL THEN
      PERFORM 1 FROM public.sessions WHERE id=NEW.session_id AND organization_id=NEW.organization_id
        AND user_id=NEW.user_id AND agent_id=NEW.agent_id AND workspace_id=NEW.workspace_id FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'execution_workspace_does_not_match_session' USING ERRCODE='23503'; END IF;
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_managed_source() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    BEGIN
      PERFORM pg_advisory_xact_lock_shared(hashtextextended(NEW.organization_id||':'||NEW.agent_id,1937337964));
      IF EXISTS(SELECT 1 FROM public.agent_runtime_bindings WHERE organization_id=NEW.organization_id AND agent_id=NEW.agent_id AND connection_id IS NOT NULL) THEN
        RAISE EXCEPTION 'Native source does not permit managed execution' USING ERRCODE='23514',CONSTRAINT='managed_execution_source';
      END IF;
      RETURN NEW;
    END $$;


CREATE FUNCTION public.synbeat_guard_prepared_workflow() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF (NEW.state='open' AND OLD.state<>'open') OR (OLD.state='open' AND NEW.state NOT IN ('open','running','cancelled'))
    THEN RAISE EXCEPTION 'invalid_prepared_workflow_transition' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_room_deletion() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.archive_deleted_at IS DISTINCT FROM OLD.archive_deleted_at AND
      (OLD.archive_deleted_at IS NOT NULL OR NOT public.synbeat_workspace_access(OLD.workspace_id,'manage') OR
       NOT EXISTS(SELECT 1 FROM public.workspaces WHERE id=OLD.workspace_id AND organization_id=OLD.organization_id AND status='archived'))
    THEN RAISE EXCEPTION 'Cannot delete room' USING ERRCODE='42501'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_team_work_job() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF TG_OP='UPDATE' AND NEW.work_delegation_id IS DISTINCT FROM OLD.work_delegation_id THEN
      RAISE EXCEPTION 'delegation_job_immutable' USING ERRCODE='23503'; END IF;
    IF TG_OP='INSERT' AND NEW.work_delegation_id IS NOT NULL AND (NEW.room_id IS NULL OR NOT EXISTS(
      SELECT 1 FROM public.work_assistant_delegations d WHERE d.id=NEW.work_delegation_id
        AND d.organization_id=NEW.organization_id AND d.user_id=NEW.user_id AND d.target_team_id=NEW.room_id
        AND public.synbeat_team_delegation_active(d.id,d.target_team_id))) THEN
      RAISE EXCEPTION 'delegation_job_invalid' USING ERRCODE='23503'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_workflow_assignee() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE station jsonb; bindings jsonb; expected integer;
  BEGIN
    SELECT s,w.authorizations INTO station,bindings FROM public.workflow_runs w,
      jsonb_array_elements(w.graph->'stations') s WHERE w.id=NEW.workflow_id AND s->>'id'=NEW.station_id;
    IF station IS NULL THEN RAISE EXCEPTION 'workflow_station_missing' USING ERRCODE='23514'; END IF;
    IF station->>'type' IN ('human_task','approval_task') OR (station->>'type'='wait_task' AND station#>>'{wait_policy,mode}'='manual') THEN
      expected:=(bindings #>> ARRAY['humans',station->>'actor_user','id'])::integer;
      IF expected IS NULL THEN RAISE EXCEPTION 'workflow_human_binding_missing' USING ERRCODE='23514'; END IF;
    ELSE expected:=NULL; END IF;
    IF NEW.assignee_user_id IS DISTINCT FROM expected THEN RAISE EXCEPTION 'workflow_assignee_mismatch' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_workflow_execution() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE station jsonb; previous public.workflow_nodes; timeout_seconds integer; delay_seconds integer; policy jsonb; run_state text; run_owner integer;
  BEGIN
    SELECT s,w.state,w.user_id INTO station,run_state,run_owner FROM public.workflow_runs w,jsonb_array_elements(w.graph->'stations') s WHERE w.id=NEW.workflow_id AND s->>'id'=NEW.station_id;
    policy:=station->'execution_policy';timeout_seconds:=(policy->>'timeout_seconds')::integer;
    IF TG_OP='INSERT' THEN
      IF NEW.deadline_at IS NOT NULL OR NEW.retry_at IS NOT NULL OR NEW.failure_kind IS NOT NULL OR NEW.failure_code IS NOT NULL
      THEN RAISE EXCEPTION 'workflow_execution_metadata_forged' USING ERRCODE='23514'; END IF;
      IF NEW.retry_of_node_id IS NOT NULL THEN
        SELECT * INTO previous FROM public.workflow_nodes WHERE id=NEW.retry_of_node_id FOR UPDATE;
        IF run_state<>'running' OR run_owner IS DISTINCT FROM nullif(current_setting('synbeat.user_id',true),'')::integer
          OR previous.id IS NULL OR previous.job_id IS NULL OR previous.state<>'failed' OR previous.workflow_id<>NEW.workflow_id OR previous.station_id<>NEW.station_id
          OR previous.iteration<>NEW.iteration OR previous.attempt+1<>NEW.attempt OR station->>'type'<>'agent_task'
          OR previous.failure_kind NOT IN ('failure','timeout') OR previous.failure_kind IS NULL
          OR NEW.attempt>coalesce((policy#>>'{retry,max_attempts}')::integer,1) OR NEW.state<>'ready'
          OR EXISTS(SELECT 1 FROM public.workflow_nodes n WHERE n.workflow_id=NEW.workflow_id AND n.station_id=NEW.station_id AND n.round>previous.round)
          OR EXISTS(SELECT 1 FROM public.execution_jobs j WHERE (j.id=previous.job_id OR j.id IN (SELECT child_job_id FROM public.room_relay_calls WHERE root_job_id=previous.job_id))
            AND j.state NOT IN ('completed','failed','cancelled'))
          OR EXISTS(SELECT 1 FROM public.execution_environment_bindings b JOIN public.execution_environments e ON e.id=b.environment_id
            WHERE (b.job_id=previous.job_id OR b.job_id IN (SELECT child_job_id FROM public.room_relay_calls WHERE root_job_id=previous.job_id))
              AND e.job_id=b.job_id AND e.state NOT IN ('idle','destroyed'))
          OR public.synbeat_room_workspace_unsettled(NEW.workspace_id,NULL)
        THEN RAISE EXCEPTION 'workflow_retry_invalid' USING ERRCODE='23514'; END IF;
        delay_seconds:=least(coalesce((policy#>>'{retry,delay_seconds}')::integer,0)*
          CASE WHEN policy#>>'{retry,strategy}'='exponential' THEN power(2,previous.attempt-1)::integer ELSE 1 END,
          coalesce((policy#>>'{retry,max_delay_seconds}')::integer,86400));
        NEW.retry_at:=previous.updated_at+make_interval(secs=>delay_seconds);
      END IF;
    ELSE
      IF (OLD.deadline_at,OLD.retry_at,OLD.retry_of_node_id) IS DISTINCT FROM (NEW.deadline_at,NEW.retry_at,NEW.retry_of_node_id)
      THEN RAISE EXCEPTION 'workflow_execution_schedule_frozen' USING ERRCODE='23514'; END IF;
      IF OLD.failure_kind IS NOT NULL AND (OLD.failure_kind,OLD.failure_code) IS DISTINCT FROM (NEW.failure_kind,NEW.failure_code)
      THEN RAISE EXCEPTION 'workflow_failure_frozen' USING ERRCODE='23514'; END IF;
      IF OLD.deadline_at<=clock_timestamp() AND OLD.state IN ('ready','running') AND NEW.state IN ('completed','rejected') AND
        (station->>'type'<>'agent_task' OR NEW.state<>'completed'
          OR NOT EXISTS(SELECT 1 FROM public.execution_jobs WHERE id=OLD.job_id AND state='completed' AND ended_at<=OLD.deadline_at AND result_hash IS NOT NULL AND published_room_message_id IS NOT NULL)
          OR EXISTS(SELECT 1 FROM public.room_relay_calls r JOIN public.execution_jobs j ON j.id=r.child_job_id WHERE r.root_job_id=OLD.job_id
            AND (j.state<>'completed' OR j.ended_at>OLD.deadline_at OR j.ended_at IS NULL OR j.result_hash IS NULL OR j.published_room_message_id IS NULL)))
      THEN RAISE EXCEPTION 'workflow_deadline_elapsed' USING ERRCODE='23514'; END IF;
      IF NEW.state='running' AND OLD.state<>'running' AND NEW.retry_at>clock_timestamp()
      THEN RAISE EXCEPTION 'workflow_retry_not_due' USING ERRCODE='23514'; END IF;
    END IF;
    IF NEW.failure_kind IS NOT NULL AND (NEW.state<>'failed' OR NEW.failure_code IS NULL)
      OR NEW.failure_code IS NOT NULL AND NEW.failure_kind IS NULL
    THEN RAISE EXCEPTION 'workflow_failure_invalid' USING ERRCODE='23514'; END IF;
    IF NEW.deadline_at IS NULL AND timeout_seconds IS NOT NULL AND
      (station->>'type'='agent_task' AND NEW.state='running' OR station->>'type'<>'agent_task' AND NEW.state='ready')
    THEN NEW.deadline_at:=clock_timestamp()+make_interval(secs=>timeout_seconds); END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_workflow_iteration() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE first_node public.workflow_nodes; max_iterations integer;
  BEGIN
    IF TG_OP='UPDATE' THEN
      IF (OLD.iteration,OLD.attempt,OLD.loop_entry) IS DISTINCT FROM (NEW.iteration,NEW.attempt,NEW.loop_entry)
      THEN RAISE EXCEPTION 'workflow_iteration_frozen' USING ERRCODE='23514'; END IF;
      RETURN NEW;
    END IF;
    IF NEW.round>1 THEN
      SELECT * INTO first_node FROM public.workflow_nodes WHERE workflow_id=NEW.workflow_id AND station_id=NEW.station_id AND round=1;
      IF first_node.id IS NULL OR first_node.loop_entry IS DISTINCT FROM NEW.loop_entry
        OR NEW.iteration>1 AND NOT EXISTS(SELECT 1 FROM public.workflow_loop_turns WHERE workflow_id=NEW.workflow_id AND entry_station_id=NEW.loop_entry AND iteration=NEW.iteration)
      THEN RAISE EXCEPTION 'workflow_iteration_missing_turn' USING ERRCODE='23514'; END IF;
    END IF;
    IF NEW.loop_entry IS NOT NULL THEN
      SELECT (graph#>>'{loop_policy,max_rounds}')::integer INTO max_iterations FROM public.workflow_runs WHERE id=NEW.workflow_id;
      IF max_iterations IS NULL OR NEW.iteration>max_iterations THEN RAISE EXCEPTION 'workflow_loop_limit' USING ERRCODE='23514'; END IF;
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_workflow_loop_turn() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE source public.workflow_nodes; run public.workflow_runs;
  BEGIN
    SELECT * INTO source FROM public.workflow_nodes WHERE id=NEW.source_node_id FOR UPDATE;
    SELECT * INTO run FROM public.workflow_runs WHERE id=NEW.workflow_id;
    IF source.id IS NULL OR run.id IS NULL OR run.state<>'running' OR source.workflow_id<>run.id
      OR source.state<>'completed' OR source.loop_entry IS DISTINCT FROM NEW.entry_station_id
      OR source.chosen_to IS DISTINCT FROM NEW.entry_station_id OR source.iteration+1<>NEW.iteration
      OR NEW.iteration>coalesce((run.graph#>>'{loop_policy,max_rounds}')::integer,0)
      OR EXISTS(SELECT 1 FROM public.workflow_nodes n WHERE n.workflow_id=run.id AND n.loop_entry=NEW.entry_station_id AND n.iteration>=NEW.iteration)
      OR EXISTS(SELECT 1 FROM (SELECT DISTINCT ON(station_id) state FROM public.workflow_nodes
        WHERE workflow_id=run.id AND loop_entry=NEW.entry_station_id ORDER BY station_id,round DESC) n WHERE n.state NOT IN ('completed','skipped'))
    THEN RAISE EXCEPTION 'workflow_loop_turn_invalid' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_workflow_node_data() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE station jsonb; graph jsonb;
  BEGIN
    SELECT w.graph,s INTO graph,station FROM public.workflow_runs w,jsonb_array_elements(w.graph->'stations') s
      WHERE w.id=NEW.workflow_id AND s->>'id'=NEW.station_id;
    IF station IS NULL THEN RAISE EXCEPTION 'workflow_station_missing' USING ERRCODE='23514'; END IF;
    IF TG_OP='UPDATE' AND (OLD.chosen_to IS NOT NULL AND OLD.chosen_to IS DISTINCT FROM NEW.chosen_to
      OR OLD.wait_until IS NOT NULL AND OLD.wait_until IS DISTINCT FROM NEW.wait_until
      OR OLD.state IN ('completed','rejected','skipped','cancelled') AND OLD.form_data IS DISTINCT FROM NEW.form_data)
    THEN RAISE EXCEPTION 'workflow_node_data_frozen' USING ERRCODE='23514'; END IF;
    IF NEW.chosen_to IS NOT NULL AND (station->>'type'<>'exclusive_gateway' OR NEW.state<>'completed'
      OR NOT EXISTS(SELECT 1 FROM jsonb_array_elements(graph->'edges') e WHERE e->>'from'=NEW.station_id AND e->>'to'=NEW.chosen_to))
    THEN RAISE EXCEPTION 'workflow_branch_mismatch' USING ERRCODE='23514'; END IF;
    IF NEW.wait_until IS NOT NULL AND (station->>'type'<>'wait_task' OR station#>>'{wait_policy,mode}'<>'timer')
    THEN RAISE EXCEPTION 'workflow_wait_mismatch' USING ERRCODE='23514'; END IF;
    IF NEW.form_data<>'{}'::jsonb AND (station->>'type' NOT IN ('human_task','approval_task') OR NEW.state<>'completed')
    THEN RAISE EXCEPTION 'workflow_form_mismatch' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_workflow_review() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE node public.workflow_nodes; run_state text; actor_name text;
  BEGIN
    SELECT * INTO node FROM public.workflow_nodes WHERE id=NEW.node_id FOR UPDATE;
    SELECT state INTO run_state FROM public.workflow_runs WHERE id=node.workflow_id;
    SELECT username INTO actor_name FROM public.users WHERE id=NEW.reviewer_user_id;
    IF node.id IS NULL OR node.state<>'ready' OR run_state IS DISTINCT FROM 'running' OR node.version<>NEW.node_version
      OR NEW.reviewer_name IS DISTINCT FROM actor_name
      OR NOT public.synbeat_workflow_reviewer(node.workflow_id,node.station_id,NEW.reviewer_user_id)
      OR NEW.decision='rejected' AND NEW.form_data<>'{}'::jsonb
    THEN RAISE EXCEPTION 'workflow_review_not_allowed' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_workflow_review_completion() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE station jsonb; required integer; approved integer; rejected integer;
  BEGIN
    IF OLD.state=NEW.state OR NEW.state NOT IN ('completed','rejected') THEN RETURN NEW; END IF;
    SELECT s INTO station FROM public.workflow_runs w,jsonb_array_elements(w.graph->'stations') s
      WHERE w.id=NEW.workflow_id AND s->>'id'=NEW.station_id;
    IF station->>'type'<>'approval_task' THEN RETURN NEW; END IF;
    required:=CASE WHEN station#>>'{approval_policy,mode}'='all' THEN jsonb_array_length(station#>'{approval_policy,approvers}') ELSE 1 END;
    SELECT count(*) FILTER(WHERE decision='approved'),count(*) FILTER(WHERE decision='rejected') INTO approved,rejected
      FROM public.workflow_reviews WHERE node_id=NEW.id;
    IF NEW.state='completed' AND (approved<required OR rejected>0) OR NEW.state='rejected' AND rejected=0
    THEN RAISE EXCEPTION 'workflow_review_incomplete' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_guard_workflow_review_deadline() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE cutoff timestamptz;
  BEGIN
    SELECT deadline_at INTO cutoff FROM public.workflow_nodes WHERE id=NEW.node_id FOR UPDATE;
    IF cutoff<=clock_timestamp()
    THEN RAISE EXCEPTION 'workflow_deadline_elapsed' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_has_mention(body text, username text) RETURNS boolean
    LANGUAGE plpgsql IMMUTABLE
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE needle TEXT:='@'||username; pos INTEGER; offset_at INTEGER:=1; before_char TEXT; after_char TEXT;
  BEGIN
    IF username IS NULL OR username='' THEN RETURN false; END IF;
    LOOP
      pos:=strpos(substr(body,offset_at),needle);
      IF pos=0 THEN RETURN false; END IF;
      pos:=pos+offset_at-1;
      before_char:=CASE WHEN pos=1 THEN '' ELSE substr(body,pos-1,1) END;
      after_char:=substr(body,pos+length(needle),1);
      IF (before_char='' OR before_char !~ '[a-zA-Z0-9_@]')
        AND (after_char='' OR after_char ~ '[[:space:]]' OR strpos(',.;:!?，。！？、)]}）】」』',after_char)>0) THEN RETURN true; END IF;
      offset_at:=pos+1;
    END LOOP;
  END $$;


CREATE FUNCTION public.synbeat_idle_environment(target text, receipt text, until_time timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE e public.execution_environments%ROWTYPE;
  BEGIN
    IF receipt IS NULL OR receipt !~ '^[a-f0-9]{64}$' OR until_time IS NULL OR until_time<=clock_timestamp()
      OR until_time>clock_timestamp()+interval '30 minutes' THEN RETURN false; END IF;
    SELECT * INTO e FROM public.execution_environments WHERE id=target AND owner_token_hash=encode(sha256(convert_to(receipt,'UTF8')),'hex') FOR UPDATE;
    IF NOT FOUND OR e.state<>'running' OR e.owner_expires_at<=clock_timestamp() OR e.expires_at<=clock_timestamp()
      OR e.hard_expires_at<=clock_timestamp() OR NOT e.creation_confirmed THEN RETURN false; END IF;
    IF NOT EXISTS(SELECT 1 FROM public.execution_jobs j WHERE j.id=e.job_id AND j.attempt=e.attempt AND j.state='running'
      AND j.lease_expires_at>clock_timestamp() AND j.organization_id=nullif(current_setting('synbeat.organization_id',true),'')
      AND j.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer) THEN RETURN false; END IF;
    IF e.purpose='tools' THEN
      IF EXISTS(SELECT 1 FROM public.execution_tool_calls WHERE job_id=e.job_id AND attempt=e.attempt AND state<>'done') THEN RETURN false; END IF;
      UPDATE public.execution_tool_grants SET status='revoked' WHERE job_id=e.job_id AND attempt=e.attempt AND payload_digest=e.policy_digest AND status='issued';
    ELSE
      UPDATE public.execution_grants SET status='revoked' WHERE job_id=e.job_id AND attempt=e.attempt AND payload_digest=e.policy_digest AND status='issued';
    END IF;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE public.execution_approvals SET status='cancelled',decided_at=clock_timestamp(),decision_reason='environment_idle'
      WHERE job_id=e.job_id AND attempt=e.attempt AND status='pending';
    UPDATE public.execution_workspace_fences SET released_at=clock_timestamp() WHERE environment_id=target AND access IN('read','shared-read') AND released_at IS NULL;
    UPDATE public.execution_environments SET state='idle',expires_at=least(until_time,hard_expires_at),updated_at=clock_timestamp(),
      owner_expires_at=clock_timestamp()+interval '60 seconds' WHERE id=target;
    RETURN true;
  END $_$;


CREATE FUNCTION public.synbeat_keep_idle_environment(target text, receipt text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE e public.execution_environments%ROWTYPE;
  BEGIN
    IF receipt IS NULL OR receipt !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
    SELECT * INTO e FROM public.execution_environments WHERE id=target AND owner_token_hash=encode(sha256(convert_to(receipt,'UTF8')),'hex') FOR UPDATE;
    IF NOT FOUND OR e.state<>'idle' OR e.expires_at<=clock_timestamp() OR e.hard_expires_at<=clock_timestamp()
      OR e.owner_expires_at<=clock_timestamp() THEN RETURN false; END IF;
    IF NOT EXISTS (SELECT 1 FROM public.execution_jobs j WHERE j.id=e.job_id AND j.attempt=e.attempt AND (j.state='completed'
      OR j.state='running' AND j.lease_expires_at>clock_timestamp()) AND j.organization_id=nullif(current_setting('synbeat.organization_id',true),'')
      AND j.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer) THEN RETURN false; END IF;
    UPDATE public.execution_environments SET updated_at=clock_timestamp(),owner_expires_at=clock_timestamp()+interval '60 seconds' WHERE id=target;
    RETURN true;
  END $_$;


CREATE FUNCTION public.synbeat_lock_collaboration_users(targets integer[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE target INTEGER; BEGIN
    IF cardinality(targets)>201 THEN RAISE EXCEPTION 'Invalid member count' USING ERRCODE='22023'; END IF;
    FOR target IN SELECT DISTINCT unnest(array_append(targets,nullif(current_setting('synbeat.user_id',true),'')::integer)) ORDER BY 1 LOOP
      PERFORM 1 FROM public.users WHERE id=target AND status='active' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Member unavailable' USING ERRCODE='42501'; END IF;
      PERFORM 1 FROM public.memberships WHERE organization_id=current_setting('synbeat.organization_id',true) AND user_id=target AND status='active' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Member unavailable' USING ERRCODE='42501'; END IF;
    END LOOP;
  END $$;


CREATE FUNCTION public.synbeat_lock_execution_users(targets integer[]) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF targets IS NULL OR cardinality(targets)>65 THEN RAISE EXCEPTION 'Invalid execution identities' USING ERRCODE='22023'; END IF;
    PERFORM id FROM public.users WHERE id=ANY(targets) ORDER BY id FOR SHARE;
    PERFORM user_id FROM public.memberships WHERE organization_id=nullif(current_setting('synbeat.organization_id',true),'')
      AND user_id=ANY(targets) ORDER BY user_id FOR SHARE;
  END $$;


CREATE FUNCTION public.synbeat_lock_model_access(funding_organization text DEFAULT NULL::text) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    DECLARE actor INTEGER := nullif(current_setting('synbeat.user_id',true),'')::integer;
      current_org TEXT := nullif(current_setting('synbeat.organization_id',true),''); member_role TEXT;
    BEGIN
      PERFORM 1 FROM public.users WHERE id=actor AND status='active' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Model access denied' USING ERRCODE='42501'; END IF;
      SELECT role INTO member_role FROM public.memberships
        WHERE organization_id=current_org AND user_id=actor AND status='active' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'Model access denied' USING ERRCODE='42501'; END IF;
      IF funding_organization IS NOT NULL AND funding_organization<>current_org THEN
        PERFORM 1 FROM public.memberships
          WHERE organization_id=funding_organization AND user_id=actor AND status='active' FOR SHARE;
        IF NOT FOUND THEN RAISE EXCEPTION 'Model access denied' USING ERRCODE='42501'; END IF;
      END IF;
      RETURN member_role;
    END $$;


CREATE FUNCTION public.synbeat_managed_source_busy(target text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
      SELECT EXISTS(SELECT 1 FROM public.execution_jobs j WHERE j.agent_id=target
        AND j.organization_id=current_setting('synbeat.organization_id',true)
        AND j.agent_owner_user_id=nullif(current_setting('synbeat.user_id',true),'')::integer
        AND (j.state IN ('queued','leased','running','retry_wait','cancel_requested') OR EXISTS(
          SELECT 1 FROM public.execution_tool_calls t WHERE t.job_id=j.id AND t.modifies
            AND (t.state='dispatched' OR t.result->>'status'='uncertain')
            AND NOT EXISTS(SELECT 1 FROM public.execution_review_acknowledgements a WHERE a.job_id=j.id AND a.attempt=t.attempt))))
        OR EXISTS(SELECT 1 FROM public.execution_environments e JOIN public.execution_jobs j ON j.id=e.job_id WHERE e.agent_id=target
          AND e.organization_id=current_setting('synbeat.organization_id',true)
          AND j.agent_owner_user_id=nullif(current_setting('synbeat.user_id',true),'')::integer AND e.state NOT IN ('destroyed','idle'))
    $$;


CREATE FUNCTION public.synbeat_membership_epoch() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF OLD.status IS DISTINCT FROM NEW.status THEN NEW.access_version:=OLD.access_version+1; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_notify_workspace_files(target text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE space public.workspaces%ROWTYPE; actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer;
  BEGIN
    SELECT * INTO space FROM public.workspaces w WHERE w.id=target AND w.organization_id=current_setting('synbeat.organization_id',true)
      AND w.status='active' AND ((w.visibility='personal' AND w.user_id=actor) OR (w.visibility='members' AND public.synbeat_workspace_access(w.id,'write')))
      AND EXISTS(SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id WHERE m.organization_id=w.organization_id
        AND m.user_id=actor AND m.status='active' AND u.status='active');
    IF NOT FOUND THEN RAISE EXCEPTION 'workspace_file_notification_denied' USING ERRCODE='42501'; END IF;
    INSERT INTO public.hub_event_outbox(organization_id,workspace_id,audience_user_id,kind,payload)
      VALUES(space.organization_id,space.id,CASE WHEN space.visibility='personal' THEN space.user_id END,'workspace.files.changed',
        jsonb_build_object('type','workspace.files.changed','organization_id',space.organization_id,'workspace_id',space.id));
  END $$;


CREATE FUNCTION public.synbeat_official_model_used() RETURNS integer
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT count(*)::integer FROM public.model_usage WHERE official_pool
      AND funding_organization_id=nullif(current_setting('synbeat.organization_id',true),'')
      AND user_id=nullif(current_setting('synbeat.user_id',true),'')::integer
      AND created_at>=(date_trunc('day',statement_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
      AND EXISTS (SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
        WHERE m.organization_id=model_usage.funding_organization_id AND m.user_id=model_usage.user_id AND m.status='active' AND u.status='active');
  $$;


CREATE FUNCTION public.synbeat_private_dispatch_scopes(batch_size integer) RETURNS TABLE(organization_id text, user_id integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF batch_size<1 OR batch_size>64 OR batch_size IS NULL THEN RAISE EXCEPTION 'invalid_dispatch_batch'; END IF;
    RETURN QUERY SELECT j.organization_id,j.user_id FROM public.execution_jobs j
      JOIN public.execution_dispatch d ON d.job_id=j.id AND d.kind='private-cloud'
      JOIN public.users u ON u.id=j.user_id AND u.status='active'
      JOIN public.memberships m ON m.organization_id=j.organization_id AND m.user_id=j.user_id AND m.status='active'
      WHERE j.state IN ('queued','retry_wait') AND j.available_at<=clock_timestamp()
        AND NOT EXISTS(SELECT 1 FROM public.execution_jobs busy WHERE busy.organization_id=j.organization_id
          AND busy.concurrency_key=j.concurrency_key AND busy.state IN ('leased','running','cancel_requested'))
      GROUP BY j.organization_id,j.user_id ORDER BY min(j.available_at),min(j.created_at),j.organization_id,j.user_id LIMIT batch_size;
  END $$;


CREATE FUNCTION public.synbeat_private_workspace_busy(space text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT EXISTS(SELECT 1 FROM public.execution_jobs
      WHERE organization_id=nullif(current_setting('synbeat.organization_id',true),'') AND workspace_id=space
        AND session_id IS NOT NULL AND NOT (authorization_snapshot ? 'deviceNodeId')
        AND state IN('leased','running','cancel_requested'));
  $$;


CREATE FUNCTION public.synbeat_publish_hub_events(batch_size integer) RETURNS TABLE(cursor_position bigint, pending boolean)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE org TEXT:=nullif(current_setting('synbeat.organization_id',true),'');actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer;
    position BIGINT; ids BIGINT[];
  BEGIN
    IF batch_size IS NULL OR batch_size<1 OR batch_size>500 THEN RAISE EXCEPTION 'invalid_event_batch'; END IF;
    IF NOT EXISTS(SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
      WHERE m.organization_id=org AND m.user_id=actor AND m.status='active' AND u.status='active') THEN
      RAISE EXCEPTION 'event_scope_denied' USING ERRCODE='42501';
    END IF;
    INSERT INTO public.hub_event_clocks(organization_id) VALUES(org) ON CONFLICT DO NOTHING;
    -- Only publication touches this lock; it never waits for business resource locks.
    SELECT sequence INTO position FROM public.hub_event_clocks WHERE organization_id=org FOR UPDATE;
    SELECT array_agg(id ORDER BY id) INTO ids FROM(SELECT id FROM public.hub_event_outbox WHERE organization_id=org AND sequence IS NULL ORDER BY id LIMIT batch_size) ready;
    IF ids IS NOT NULL THEN
      UPDATE public.hub_event_outbox e SET sequence=position+ready.n FROM unnest(ids) WITH ORDINALITY ready(id,n) WHERE e.id=ready.id;
      position:=position+cardinality(ids);
      UPDATE public.hub_event_clocks SET sequence=position WHERE organization_id=org;
    END IF;
    RETURN QUERY SELECT position,EXISTS(SELECT 1 FROM public.hub_event_outbox WHERE organization_id=org AND sequence IS NULL);
  END $$;


CREATE FUNCTION public.synbeat_record_runtime_audit() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE action TEXT; object_type TEXT; run TEXT; workspace TEXT; agent TEXT; room TEXT; actor INTEGER; object_id TEXT; payload JSONB; event_id BIGINT;
  BEGIN
    actor:=NEW.user_id;
    IF TG_TABLE_NAME='execution_jobs' THEN
      IF TG_OP='UPDATE' AND NEW.state=OLD.state THEN RETURN NEW; END IF;
      action:='task.'||NEW.state;object_type:='task';object_id:=NEW.id;run:=NEW.id;
      workspace:=NEW.workspace_id;agent:=NEW.agent_id;room:=NEW.room_id;
      payload:=jsonb_build_object('state',NEW.state,'attempt',NEW.attempt,'failure_code',NEW.failure_code);
    ELSIF TG_TABLE_NAME='execution_approvals' THEN
      IF TG_OP='UPDATE' AND NEW.status=OLD.status THEN RETURN NEW; END IF;
      action:='approval.'||NEW.status;object_type:='approval';object_id:=NEW.id;run:=NEW.job_id;
      workspace:=NEW.workspace_id;agent:=NEW.agent_id;room:=NEW.room_id;actor:=coalesce(NEW.decided_by,actor);
      payload:=jsonb_build_object('status',NEW.status,'severity',NEW.severity,'attempt',NEW.attempt);
    ELSE
      action:=CASE WHEN TG_OP='INSERT' OR NEW.lifecycle_state IS DISTINCT FROM OLD.lifecycle_state
        THEN 'agent.'||NEW.lifecycle_state ELSE 'agent.state_updated' END;
      object_type:='agent';object_id:=NEW.agent_id;agent:=NEW.agent_id;
      payload:=jsonb_build_object('state',NEW.lifecycle_state,'version',NEW.version);
    END IF;
    INSERT INTO public.runtime_audit_events(organization_id,user_id,action,object_type,object_id,run_id,workspace_id,agent_id,room_id,payload)
      VALUES (NEW.organization_id,actor,action,object_type,object_id,run,workspace,agent,room,payload)
      RETURNING id INTO event_id;
    INSERT INTO public.runtime_external_events(event_id,organization_id) VALUES(event_id,NEW.organization_id);
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_recover_execution_leases(batch_size integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    DECLARE j public.execution_jobs%ROWTYPE; next_state TEXT; reason TEXT; changed INTEGER:=0; revoked BOOLEAN;
    BEGIN
      IF batch_size IS NULL OR batch_size<1 OR batch_size>200 THEN RAISE EXCEPTION 'Invalid recovery batch' USING ERRCODE='22023'; END IF;
      FOR j IN SELECT q.* FROM public.execution_jobs q
        WHERE q.state IN ('queued','retry_wait','leased','running','cancel_requested') AND (
          q.lease_expires_at<=clock_timestamp() OR NOT EXISTS (
            SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
            WHERE m.organization_id=q.organization_id AND m.user_id=q.user_id AND m.status='active' AND u.status='active' AND m.access_version=q.membership_version))
        ORDER BY q.lease_expires_at NULLS FIRST,q.created_at,q.id LIMIT batch_size FOR UPDATE OF q SKIP LOCKED
      LOOP
        revoked:=NOT EXISTS (SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
          WHERE m.organization_id=j.organization_id AND m.user_id=j.user_id AND m.status='active' AND u.status='active' AND m.access_version=j.membership_version);
        reason:=CASE WHEN revoked THEN 'authorization_revoked' ELSE 'lease_expired' END;
        next_state:=CASE WHEN revoked OR j.state IN ('running','cancel_requested') THEN 'interrupted'
          WHEN j.attempt<j.max_attempts THEN 'retry_wait' ELSE 'failed' END;
        UPDATE public.execution_attempts SET state=CASE WHEN next_state='retry_wait' THEN 'failed' ELSE next_state END,
          ended_at=clock_timestamp(),failure_code=reason WHERE job_id=j.id AND attempt=j.attempt AND ended_at IS NULL;
        UPDATE public.execution_jobs SET state=next_state,lease_owner=NULL,lease_token_hash=NULL,lease_expires_at=NULL,
          ended_at=CASE WHEN next_state='retry_wait' THEN NULL ELSE clock_timestamp() END,
          available_at=clock_timestamp()+interval '1 second',failure_code=reason,version=version+1,updated_at=clock_timestamp() WHERE id=j.id;
        changed:=changed+1;
      END LOOP;
      RETURN changed;
    END $$;


CREATE FUNCTION public.synbeat_recover_model_usage(batch_size integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE changed INTEGER;
  BEGIN
    IF batch_size IS NULL OR batch_size<1 OR batch_size>200 THEN RAISE EXCEPTION 'Invalid recovery batch' USING ERRCODE='22023'; END IF;
    WITH pending AS (SELECT u.id FROM public.model_usage u LEFT JOIN public.execution_jobs j ON j.id=u.job_id
      WHERE u.status='active' AND (u.deadline_at<=clock_timestamp() OR j.attempt<>u.attempt
        OR j.state IN ('completed','failed','cancelled','interrupted','retry_wait') OR j.lease_expires_at<=clock_timestamp())
      ORDER BY u.deadline_at,u.id LIMIT batch_size FOR UPDATE OF u SKIP LOCKED)
    UPDATE public.model_usage SET status='interrupted',completed_at=clock_timestamp() WHERE id IN (SELECT id FROM pending);
    GET DIAGNOSTICS changed=ROW_COUNT;RETURN changed;
  END $$;


CREATE FUNCTION public.synbeat_recover_native_tasks(batch integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    DECLARE changed INTEGER;
    BEGIN
      IF batch<1 OR batch>200 OR batch IS NULL THEN RAISE EXCEPTION 'Invalid recovery batch' USING ERRCODE='22023'; END IF;
      WITH expired AS (SELECT id FROM public.native_runtime_tasks WHERE state IN ('queued','running','cancelling')
        AND (deadline_at<=clock_timestamp() OR state<>'queued' AND lease_until<=clock_timestamp()) ORDER BY id LIMIT batch FOR UPDATE SKIP LOCKED)
      UPDATE public.native_runtime_tasks t SET state=CASE WHEN state='queued' THEN 'cancelled' ELSE 'unknown' END,ended_at=clock_timestamp()
        FROM expired e WHERE t.id=e.id;
      GET DIAGNOSTICS changed=ROW_COUNT;
      RETURN changed;
    END $$;


CREATE FUNCTION public.synbeat_recover_tool_calls(batch_size integer) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE r RECORD;changed INTEGER:=0;
  BEGIN
    IF batch_size IS NULL OR batch_size<1 OR batch_size>200 THEN RAISE EXCEPTION 'Invalid recovery batch' USING ERRCODE='22023'; END IF;
    FOR r IN SELECT j.id,c.attempt FROM public.execution_tool_calls c JOIN public.execution_jobs j ON j.id=c.job_id
      JOIN public.execution_tool_grants g ON g.job_id=c.job_id AND g.attempt=c.attempt
      WHERE c.state<>'done' AND (c.deadline_at<=clock_timestamp() OR g.status<>'issued' OR g.expires_at<=clock_timestamp()
        OR j.state<>'running' OR j.attempt<>c.attempt OR j.lease_expires_at<=clock_timestamp()
        OR NOT EXISTS(SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id WHERE m.organization_id=j.organization_id
          AND m.user_id=j.user_id AND m.status='active' AND m.access_version=j.membership_version AND u.status='active'))
      ORDER BY c.deadline_at,c.job_id LIMIT batch_size FOR UPDATE OF j SKIP LOCKED
    LOOP
      PERFORM public.synbeat_stop_tool_attempt(r.id,r.attempt,'工具调用租约或授权已失效，不会自动重放。');changed:=changed+1;
    END LOOP;
    RETURN changed;
  END $$;


CREATE FUNCTION public.synbeat_renew_execution_environment(job text, try_number integer, purpose_name text, prev_digest text, next_digest text, next_expiry timestamp with time zone) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE org TEXT:=nullif(current_setting('synbeat.organization_id',true),'');
    actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer;
    valid BOOLEAN:=false;
  BEGIN
    IF org IS NULL OR actor IS NULL OR purpose_name NOT IN ('runtime','tools')
      OR prev_digest IS NULL OR prev_digest !~ '^[a-f0-9]{64}$'
      OR next_digest IS NULL OR next_digest !~ '^[a-f0-9]{64}$'
      OR next_expiry IS NULL OR next_expiry<=clock_timestamp() THEN RETURN false; END IF;
    IF purpose_name='tools' THEN
      SELECT EXISTS(
        SELECT 1 FROM public.execution_tool_grants g JOIN public.execution_jobs j ON j.id=g.job_id
        WHERE g.organization_id=org AND g.user_id=actor AND g.job_id=job AND g.attempt=try_number
          AND g.status='issued' AND g.payload_digest=next_digest AND g.previous_payload_digest=prev_digest
          AND g.expires_at=next_expiry AND g.expires_at>clock_timestamp()
          AND j.organization_id=org AND j.user_id=actor AND j.attempt=try_number
          AND j.state='running' AND j.lease_expires_at>clock_timestamp()
      ) INTO valid;
    ELSE
      SELECT EXISTS(
        SELECT 1 FROM public.execution_grants g JOIN public.execution_jobs j ON j.id=g.job_id
        WHERE g.organization_id=org AND g.user_id=actor AND g.job_id=job AND g.attempt=try_number
          AND g.status='issued' AND g.payload_digest=next_digest AND g.previous_payload_digest=prev_digest
          AND g.expires_at=next_expiry AND g.expires_at>clock_timestamp()
          AND j.organization_id=org AND j.user_id=actor AND j.attempt=try_number
          AND j.state='running' AND j.lease_expires_at>clock_timestamp()
      ) INTO valid;
    END IF;
    IF NOT valid THEN RETURN false; END IF;
    UPDATE public.execution_environments
      SET policy_digest=next_digest,expires_at=least(next_expiry,hard_expires_at),updated_at=clock_timestamp()
      WHERE organization_id=org AND user_id=actor AND job_id=job AND attempt=try_number AND purpose=purpose_name
        AND policy_digest=prev_digest AND state IN ('reserved','starting','running','awaiting_approval')
        AND hard_expires_at>clock_timestamp();
    UPDATE public.execution_environment_bindings
      SET policy_digest=next_digest
      WHERE organization_id=org AND user_id=actor AND job_id=job AND attempt=try_number AND purpose=purpose_name
        AND policy_digest=prev_digest;
    RETURN true;
  END $_$;


CREATE FUNCTION public.synbeat_requeue_external_event(delivery uuid) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer; org TEXT:=current_setting('synbeat.organization_id',true);
  BEGIN
    IF NOT public.synbeat_runtime_admin() THEN RETURN false; END IF;
    UPDATE public.runtime_external_events d SET status='pending',attempts=0,available_at=clock_timestamp(),last_error=NULL
      WHERE d.id=delivery AND d.organization_id=org AND d.status IN ('failed','dead_letter');
    IF NOT FOUND THEN RETURN false; END IF;
    INSERT INTO public.runtime_audit_events(organization_id,user_id,action,object_type,object_id)
      VALUES(org,actor,'runtime.outbox_requeued','external_delivery',delivery::text);
    RETURN true;
  END $$;


CREATE FUNCTION public.synbeat_reuse_environment(target text, receipt text, new_job text, new_attempt integer, new_digest text, boundary text) RETURNS TABLE(token text, expires_at timestamp with time zone, backend_ref text)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE e public.execution_environments%ROWTYPE;j public.execution_jobs%ROWTYPE;f public.execution_workspace_fences%ROWTYPE;
    next_receipt TEXT;grant_expiry TIMESTAMPTZ;
  BEGIN
    IF receipt IS NULL OR receipt !~ '^[a-f0-9]{64}$' OR boundary IS NULL OR boundary !~ '^[a-f0-9]{64}$' THEN RETURN; END IF;
    SELECT * INTO e FROM public.execution_environments WHERE id=target AND owner_token_hash=encode(sha256(convert_to(receipt,'UTF8')),'hex');
    IF NOT FOUND THEN RETURN; END IF;
    FOR f IN SELECT * FROM public.execution_workspace_fences WHERE environment_id=target ORDER BY resource_key COLLATE "C" LOOP
      PERFORM pg_advisory_xact_lock(hashtextextended(e.organization_id||':'||f.resource_key,1937337959));
    END LOOP;
    SELECT * INTO e FROM public.execution_environments WHERE id=target AND owner_token_hash=encode(sha256(convert_to(receipt,'UTF8')),'hex') FOR UPDATE;
    IF NOT FOUND OR e.state<>'idle' OR e.expires_at<=clock_timestamp() OR e.hard_expires_at<=clock_timestamp()
      OR e.owner_expires_at<=clock_timestamp() OR e.boundary_hash<>boundary OR NOT e.creation_confirmed THEN RETURN; END IF;
    SELECT * INTO j FROM public.execution_jobs WHERE id=new_job AND attempt=new_attempt AND state='running' AND lease_expires_at>clock_timestamp()
      AND organization_id=nullif(current_setting('synbeat.organization_id',true),'') AND user_id=nullif(current_setting('synbeat.user_id',true),'')::integer;
    IF NOT FOUND OR j.id=e.job_id OR j.organization_id<>e.organization_id OR j.workspace_id<>e.workspace_id OR j.agent_id<>e.agent_id
      OR coalesce(j.session_id,'room:'||j.room_id||':'||j.agent_id)<>e.session_id THEN RETURN; END IF;
    IF EXISTS(SELECT 1 FROM public.execution_jobs WHERE id=e.job_id AND state NOT IN ('completed','failed','cancelled','interrupted')) THEN RETURN; END IF;
    IF e.purpose='tools' THEN
      SELECT g.expires_at INTO grant_expiry FROM public.execution_tool_grants g WHERE g.job_id=j.id AND g.attempt=j.attempt AND g.payload_digest=new_digest
        AND g.status='issued' AND g.issued_at<=clock_timestamp() AND g.expires_at>clock_timestamp();
    ELSE
      SELECT g.expires_at INTO grant_expiry FROM public.execution_grants g WHERE g.job_id=j.id AND g.attempt=j.attempt AND g.payload_digest=new_digest
        AND g.status='issued' AND g.issued_at<=clock_timestamp() AND g.expires_at>clock_timestamp();
    END IF;
    IF grant_expiry IS NULL THEN RETURN; END IF;
    IF EXISTS(SELECT 1 FROM public.execution_environment_bindings WHERE job_id=j.id AND attempt=j.attempt AND purpose=e.purpose) THEN RETURN; END IF;
    IF EXISTS(SELECT 1 FROM public.execution_workspace_fences own JOIN public.execution_workspace_fences other
      ON other.organization_id=own.organization_id AND other.resource_key=own.resource_key AND other.environment_id<>own.environment_id
      WHERE own.environment_id=target AND other.released_at IS NULL AND (own.access='write' OR other.access='write' OR (own.access='read' AND other.access='shared-write') OR (own.access='shared-write' AND other.access='read')))
      THEN RAISE EXCEPTION 'environment_workspace_busy' USING ERRCODE='P0001'; END IF;
    next_receipt:=encode(sha256(convert_to(gen_random_uuid()::text||gen_random_uuid()::text,'UTF8')),'hex');
    INSERT INTO public.execution_environment_bindings(organization_id,user_id,job_id,attempt,purpose,environment_id,policy_digest)
      VALUES(j.organization_id,j.user_id,j.id,j.attempt,e.purpose,e.id,new_digest);
    UPDATE public.execution_workspace_fences SET released_at=NULL WHERE environment_id=target;
    UPDATE public.execution_environments SET user_id=j.user_id,job_id=j.id,attempt=j.attempt,policy_digest=new_digest,
      state='running',owner_token_hash=encode(sha256(convert_to(next_receipt,'UTF8')),'hex'),owner_expires_at=clock_timestamp()+interval '60 seconds',
      expires_at=least(grant_expiry,e.hard_expires_at),updated_at=clock_timestamp() WHERE execution_environments.id=target;
    token:=next_receipt;expires_at:=least(grant_expiry,e.hard_expires_at);backend_ref:=e.backend_ref;RETURN NEXT;
  END $_$;


CREATE FUNCTION public.synbeat_review_notice_resolved() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF TG_TABLE_NAME='workflow_reviews' THEN
      UPDATE public.notification_inbox SET read_at=clock_timestamp()
        WHERE task_node_id=NEW.node_id AND user_id=NEW.reviewer_user_id AND task_kind='task_review' AND read_at IS NULL;
    ELSE
      UPDATE public.notification_inbox SET read_at=clock_timestamp()
        WHERE task_node_id=NEW.id AND task_kind='task_review' AND read_at IS NULL;
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_revoke_execution_tools(org text, job text, try_number integer, receipt text) RETURNS boolean
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
  BEGIN
    IF receipt IS NULL OR receipt !~ '^[a-f0-9]{64}$' THEN RETURN false; END IF;
    PERFORM 1 FROM public.execution_jobs j JOIN public.execution_attempts a ON a.job_id=j.id WHERE j.organization_id=org AND j.id=job
      AND a.attempt=try_number AND a.lease_token_hash=encode(sha256(convert_to(receipt,'UTF8')),'hex') FOR UPDATE OF j;
    IF NOT FOUND THEN RETURN false; END IF;
    PERFORM public.synbeat_stop_tool_attempt(job,try_number,'工具执行授权已关闭，不会重放调用。');RETURN true;
  END $_$;


CREATE FUNCTION public.synbeat_revoke_room_executions(target_room text, target_agent text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE org TEXT:=nullif(current_setting('synbeat.organization_id',true),'');
    actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer; space TEXT;
  BEGIN
    PERFORM public.synbeat_lock_execution_users(ARRAY[actor]);
    SELECT s.workspace_id INTO space FROM public.room_execution_settings s WHERE s.organization_id=org
      AND s.room_id=target_room AND s.agent_id=target_agent AND s.owner_user_id=actor;
    IF space IS NULL THEN RAISE EXCEPTION 'room_consent_owner_required' USING ERRCODE='42501'; END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(org||':'||space,1937337955));
    IF NOT public.synbeat_workspace_access(space,'write') THEN RAISE EXCEPTION 'room_consent_owner_required' USING ERRCODE='42501'; END IF;
    PERFORM j.id FROM public.execution_jobs j WHERE j.organization_id=org AND j.room_id=target_room AND j.agent_id=target_agent
      AND j.state IN ('queued','retry_wait','leased','running','cancel_requested') ORDER BY j.id FOR UPDATE;
    UPDATE public.execution_attempts a SET state='cancelled',ended_at=clock_timestamp(),failure_code='environment_revoked'
      FROM public.execution_jobs j WHERE j.id=a.job_id AND j.organization_id=org AND j.room_id=target_room AND j.agent_id=target_agent
        AND j.state IN ('queued','retry_wait','leased') AND a.ended_at IS NULL;
    UPDATE public.execution_jobs SET state=CASE WHEN state IN ('running','cancel_requested') THEN 'cancel_requested' ELSE 'cancelled' END,
      ended_at=CASE WHEN state IN ('running','cancel_requested') THEN NULL ELSE clock_timestamp() END,
      lease_owner=CASE WHEN state IN ('running','cancel_requested') THEN lease_owner ELSE NULL END,
      lease_token_hash=CASE WHEN state IN ('running','cancel_requested') THEN lease_token_hash ELSE NULL END,
      lease_expires_at=CASE WHEN state IN ('running','cancel_requested') THEN lease_expires_at ELSE NULL END,
      failure_code='environment_revoked',version=version+1,updated_at=clock_timestamp()
      WHERE organization_id=org AND room_id=target_room AND agent_id=target_agent AND state IN ('queued','retry_wait','leased','running','cancel_requested');
  END $$;


CREATE FUNCTION public.synbeat_revoke_room_invitations() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF TG_TABLE_NAME='users' THEN
      IF NEW.status IS DISTINCT FROM OLD.status THEN
        UPDATE public.team_room_invitations SET status='revoked' WHERE invited_by=NEW.id AND status='pending';
      END IF;
    ELSIF (NEW.role,NEW.status) IS DISTINCT FROM (OLD.role,OLD.status) THEN
      UPDATE public.team_room_invitations SET status='revoked' WHERE invited_by=NEW.user_id AND organization_id=NEW.organization_id AND status='pending';
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_room_avatar_members(target_room text) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    WITH room AS (
      SELECT id,organization_id,workspace_id,conversation_kind,steward_agent_id FROM public.team_rooms
      WHERE id=target_room AND organization_id=current_setting('synbeat.organization_id',true)
        AND public.synbeat_workspace_access(workspace_id)
    ), members AS (
      (SELECT 'human' AS kind,u.public_id AS id,u.username AS name,u.avatar_data_url,
          row_number() OVER(ORDER BY w.created_at,w.user_id) AS slot
        FROM room r JOIN public.workspace_members w ON w.organization_id=r.organization_id AND w.workspace_id=r.workspace_id
        JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id
        JOIN public.users u ON u.id=w.user_id
        WHERE r.conversation_kind<>'agent_team' AND w.status='active' AND m.status='active'
          AND u.status='active' AND w.membership_version=m.access_version ORDER BY slot LIMIT 4)
      UNION ALL
      (SELECT 'agent',a.agent_id,a.display_name,p.avatar_data_url,
          row_number() OVER(ORDER BY (a.agent_id=r.steward_agent_id) DESC NULLS LAST,a.created_at,a.agent_id)
        FROM room r JOIN public.team_room_agents a ON a.organization_id=r.organization_id AND a.room_id=r.id
        JOIN public.agents p ON p.organization_id=a.organization_id AND p.user_id=a.owner_user_id AND p.id=a.agent_id
        JOIN public.workspace_members w ON w.organization_id=r.organization_id AND w.workspace_id=r.workspace_id AND w.user_id=a.owner_user_id
        JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id
        JOIN public.users u ON u.id=w.user_id
        WHERE a.status='active' AND w.status='active' AND w.role<>'viewer' AND m.status='active'
          AND u.status='active' AND w.membership_version=m.access_version ORDER BY 5 LIMIT 4)
    )
    SELECT coalesce(jsonb_agg(to_jsonb(s)-'slot' ORDER BY slot,kind DESC),'[]'::jsonb)
    FROM (SELECT * FROM members ORDER BY slot,kind DESC LIMIT 4) s
  $$;


CREATE FUNCTION public.synbeat_room_inbox_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,audience_user_id,kind,payload)
      SELECT NEW.organization_id,r.workspace_id,NEW.room_id,NEW.user_id,'team.room.read',
        jsonb_build_object('type','team.room.read','organization_id',NEW.organization_id,'room_id',NEW.room_id)
      FROM public.team_rooms r WHERE r.id=NEW.room_id AND r.organization_id=NEW.organization_id;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_room_invitation(action text, target text, reference text DEFAULT NULL::text, combined boolean DEFAULT false) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer;
    scope TEXT:=current_setting('synbeat.organization_id',true); inviter INTEGER;
    invitation public.team_room_invitations%ROWTYPE; room public.team_rooms%ROWTYPE;
    organization_member public.memberships%ROWTYPE; recipient public.memberships%ROWTYPE;
    member public.workspace_members%ROWTYPE; space public.workspaces%ROWTYPE;
    output JSONB; can_invite BOOLEAN; identity_id INTEGER;
  BEGIN
    IF action IS NULL OR action NOT IN('create','list','revoke','preview','accept') OR target IS NULL OR length(target)>200
      THEN RAISE EXCEPTION 'invitation_invalid' USING ERRCODE='22023'; END IF;
    IF action IN('preview','accept') THEN
      SELECT * INTO invitation FROM public.team_room_invitations WHERE token_hash=target;
      IF NOT FOUND THEN RAISE EXCEPTION 'invitation_missing' USING ERRCODE='P0002'; END IF;
      SELECT * INTO room FROM public.team_rooms WHERE id=invitation.room_id AND organization_id=invitation.organization_id;
      inviter:=invitation.invited_by;
    ELSE
      SELECT * INTO room FROM public.team_rooms WHERE id=target AND organization_id=scope;
      inviter:=actor;
    END IF;
    IF room.id IS NULL THEN RAISE EXCEPTION 'invitation_missing' USING ERRCODE='P0002'; END IF;
    -- Match identity operations: lock accounts before organization, then workspace.
    FOR identity_id IN SELECT DISTINCT unnest(ARRAY[actor,inviter]) ORDER BY 1 LOOP
      PERFORM 1 FROM public.users WHERE id=identity_id AND status='active' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'invitation_denied' USING ERRCODE='42501'; END IF;
    END LOOP;
    IF NOT EXISTS(SELECT 1 FROM public.memberships WHERE organization_id=scope AND user_id=actor AND status='active')
      THEN RAISE EXCEPTION 'invitation_denied' USING ERRCODE='42501'; END IF;
    PERFORM 1 FROM public.organizations WHERE id=room.organization_id FOR UPDATE;
    PERFORM 1 FROM public.memberships WHERE organization_id=room.organization_id AND user_id=inviter FOR SHARE;
    PERFORM pg_advisory_xact_lock(hashtextextended(room.organization_id||':'||room.workspace_id,1937337955));
    SELECT * INTO space FROM public.workspaces WHERE id=room.workspace_id AND organization_id=room.organization_id;
    SELECT * INTO room FROM public.team_rooms WHERE id=room.id;
    SELECT * INTO organization_member FROM public.memberships WHERE organization_id=room.organization_id AND user_id=inviter;
    SELECT * INTO member FROM public.workspace_members WHERE organization_id=room.organization_id AND workspace_id=room.workspace_id AND user_id=inviter;
    IF space.status<>'active' OR room.conversation_kind<>'collaboration' THEN RAISE EXCEPTION 'invitation_unavailable' USING ERRCODE='P0001'; END IF;
    IF organization_member.id IS NULL OR organization_member.status<>'active' OR member.user_id IS NULL
      OR member.status<>'active' OR member.role='viewer' OR member.membership_version<>organization_member.access_version
      THEN RAISE EXCEPTION 'invitation_denied' USING ERRCODE='42501'; END IF;
    can_invite:=organization_member.role IN('owner','admin') AND room.organization_id NOT LIKE 'personal-%';
    IF action='create' THEN
      IF reference IS NULL OR reference !~ '^[a-f0-9]{64}$' OR combined IS NULL THEN RAISE EXCEPTION 'invitation_invalid' USING ERRCODE='22023'; END IF;
      IF room.organization_id LIKE 'personal-%' OR combined AND NOT can_invite THEN RAISE EXCEPTION 'invitation_denied' USING ERRCODE='42501'; END IF;
      INSERT INTO public.team_room_invitations(id,organization_id,room_id,workspace_id,token_hash,invited_by,join_organization,membership_version,workspace_version)
        VALUES(gen_random_uuid()::text,room.organization_id,room.id,room.workspace_id,reference,actor,combined,organization_member.access_version,member.version) RETURNING * INTO invitation;
    ELSIF action='list' THEN
      SELECT coalesce(jsonb_agg(item ORDER BY created_at DESC,id),'[]'::jsonb) INTO output FROM (
        SELECT i.id,i.created_at,jsonb_build_object('id',i.id,'room_id',i.room_id,'organization_id',i.organization_id,'join_organization',i.join_organization,
          'status',CASE WHEN i.status='pending' AND i.expires_at<=clock_timestamp() THEN 'expired' ELSE i.status END,'expires_at',i.expires_at) AS item
        FROM public.team_room_invitations i WHERE i.room_id=room.id AND i.organization_id=room.organization_id
          AND (member.role IN('owner','manager') OR i.invited_by=actor) ORDER BY i.created_at DESC,i.id LIMIT 200
      ) listed;
      RETURN jsonb_build_object('items',output,'can_invite_organization',can_invite);
    ELSIF action='revoke' THEN
      SELECT * INTO invitation FROM public.team_room_invitations WHERE id=reference AND room_id=room.id AND organization_id=room.organization_id FOR UPDATE;
      IF NOT FOUND OR member.role NOT IN('owner','manager') AND invitation.invited_by<>actor
        THEN RAISE EXCEPTION 'invitation_missing' USING ERRCODE='P0002'; END IF;
      UPDATE public.team_room_invitations SET status='revoked' WHERE id=invitation.id AND status='pending';
      RETURN jsonb_build_object('ok',true);
    ELSE
      SELECT * INTO invitation FROM public.team_room_invitations WHERE id=invitation.id FOR UPDATE;
      IF invitation.status<>'pending' OR invitation.expires_at<=clock_timestamp()
        OR invitation.membership_version<>organization_member.access_version OR invitation.workspace_version<>member.version
        THEN RAISE EXCEPTION 'invitation_unavailable' USING ERRCODE='P0001'; END IF;
      IF invitation.join_organization AND NOT can_invite THEN RAISE EXCEPTION 'invitation_denied' USING ERRCODE='42501'; END IF;
      SELECT * INTO recipient FROM public.memberships WHERE organization_id=room.organization_id AND user_id=actor;
      IF (recipient.id IS NULL OR recipient.status<>'active') AND NOT invitation.join_organization
        THEN RAISE EXCEPTION 'invitation_denied' USING ERRCODE='42501'; END IF;
      IF action='accept' THEN
        -- Active members keep their role; do not take an UPDATE lock after the
        -- workspace lock while another operation holds an identity SHARE lock.
        IF recipient.id IS NULL OR recipient.status<>'active' THEN
          INSERT INTO public.memberships(id,organization_id,user_id,role,status)
            VALUES(gen_random_uuid()::text,room.organization_id,actor,'member','active')
            ON CONFLICT(organization_id,user_id) DO UPDATE SET role='member',status='active' WHERE memberships.status<>'active';
        END IF;
        SELECT * INTO recipient FROM public.memberships WHERE organization_id=room.organization_id AND user_id=actor;
        INSERT INTO public.workspace_members(organization_id,workspace_id,user_id,role,status,membership_version)
          VALUES(room.organization_id,room.workspace_id,actor,'member','active',recipient.access_version)
          ON CONFLICT(organization_id,workspace_id,user_id) DO UPDATE SET role='member',status='active',membership_version=EXCLUDED.membership_version,
            version=workspace_members.version+1,updated_at=clock_timestamp()
          WHERE workspace_members.status<>'active' OR workspace_members.membership_version<>EXCLUDED.membership_version;
        UPDATE public.team_room_invitations SET status='accepted',accepted_by=actor WHERE id=invitation.id;
        RETURN jsonb_build_object('organization_id',room.organization_id,'room_id',room.id,'workspace_id',room.workspace_id);
      END IF;
    END IF;
    output:=jsonb_build_object('id',invitation.id,'room_id',invitation.room_id,'organization_id',invitation.organization_id,
      'join_organization',invitation.join_organization,'status',invitation.status,'expires_at',invitation.expires_at);
    IF action='preview' THEN
      output:=output||jsonb_build_object('room_name',room.name,'organization_name',(SELECT name FROM public.organizations WHERE id=room.organization_id),
        'invited_by',(SELECT username FROM public.users WHERE id=inviter),'needs_organization_membership',recipient.id IS NULL OR recipient.status<>'active',
        'access_description','加入后可查看本群历史消息、共享文件和工作成果；智能体、私人记忆与工具仍需分别授权。');
    END IF;
    RETURN output;
  END $_$;


CREATE FUNCTION public.synbeat_room_member_portraits(target_room text, people text[], include_agents boolean) RETURNS TABLE(kind text, subject_id text, avatar_data_url text)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    WITH members AS (
      SELECT r.id,r.organization_id,r.workspace_id,w.user_id,w.role,u.public_id
      FROM public.team_rooms r
      JOIN public.workspace_members w ON w.organization_id=r.organization_id AND w.workspace_id=r.workspace_id
      JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id
      JOIN public.users u ON u.id=w.user_id
      WHERE r.id=target_room AND r.organization_id=current_setting('synbeat.organization_id',true)
        AND public.synbeat_workspace_access(r.workspace_id)
        AND w.status='active' AND m.status='active' AND u.status='active' AND w.membership_version=m.access_version
    )
    SELECT 'user',m.public_id,u.avatar_data_url FROM members m JOIN public.users u ON u.id=m.user_id
      WHERE m.public_id=ANY(people)
    UNION ALL
    SELECT 'agent',a.agent_id,p.avatar_data_url FROM members m
      JOIN public.team_room_agents a ON a.organization_id=m.organization_id AND a.room_id=m.id
        AND a.workspace_id=m.workspace_id AND a.owner_user_id=m.user_id
      JOIN public.agents p ON p.organization_id=a.organization_id AND p.user_id=a.owner_user_id AND p.id=a.agent_id
      WHERE include_agents AND m.role<>'viewer' AND a.status='active'
  $$;


CREATE FUNCTION public.synbeat_room_mention_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.sender_type<>'human' OR (NEW.announcement_text IS NOT NULL AND NOT NEW.announcement_notify) THEN RETURN NEW; END IF;
    INSERT INTO public.notification_inbox(organization_id,room_id,room_message_id,user_id)
      SELECT NEW.organization_id,NEW.room_id,NEW.id,u.id
      FROM public.team_rooms r JOIN public.workspace_members w ON w.workspace_id=r.workspace_id AND w.organization_id=r.organization_id
      JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id
      JOIN public.users u ON u.id=m.user_id
      WHERE r.id=NEW.room_id AND r.organization_id=NEW.organization_id AND r.conversation_kind='collaboration'
        AND w.status='active' AND m.status='active' AND u.status='active' AND w.membership_version=m.access_version
        AND u.id<>NEW.sender_user_id AND (NEW.announcement_notify OR public.synbeat_has_mention(NEW.body,u.username));
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_room_retry_source(target_room text, target_job text) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer;
    org TEXT:=current_setting('synbeat.organization_id',true); j public.execution_jobs%ROWTYPE;
  BEGIN
    SELECT q.* INTO j FROM public.execution_jobs q JOIN public.execution_dispatch d ON d.job_id=q.id AND d.kind='room-cloud'
      WHERE q.id=target_job AND q.room_id=target_room AND q.organization_id=org;
    IF NOT FOUND OR NOT public.synbeat_workspace_access(j.workspace_id,'write')
      OR (j.user_id<>actor AND NOT public.synbeat_workspace_access(j.workspace_id,'manage')) THEN RETURN NULL; END IF;
    RETURN jsonb_build_object('id',j.id,'room_id',j.room_id,'agent_id',j.agent_id,'prompt',j.prompt,'work_delegation_id',j.work_delegation_id,
      'request_message_id',(SELECT request_message_id FROM public.execution_dispatch WHERE job_id=j.id),
      'retryable',j.state IN ('failed','cancelled','interrupted')
        AND j.failure_code IS DISTINCT FROM 'mention_superseded'
        AND NOT EXISTS(SELECT 1 FROM public.execution_jobs r WHERE r.retry_of=j.id)
        AND NOT EXISTS(SELECT 1 FROM public.workflow_nodes n WHERE n.job_id=j.id OR n.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=j.id))
        AND NOT EXISTS(SELECT 1 FROM public.execution_schedule_runs s WHERE s.job_id=j.id OR s.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=j.id)));
  END $$;


CREATE FUNCTION public.synbeat_room_tasks(target_room text, target_job text, batch_size integer) RETURNS SETOF jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF batch_size IS NULL OR batch_size<1 OR batch_size>100 THEN RAISE EXCEPTION 'invalid_room_batch'; END IF;
    IF NOT EXISTS(SELECT 1 FROM public.team_rooms r WHERE r.id=target_room
      AND r.organization_id=current_setting('synbeat.organization_id',true) AND public.synbeat_workspace_access(r.workspace_id)) THEN RETURN; END IF;
    RETURN QUERY SELECT jsonb_build_object('id',j.id,'room_id',j.room_id,'agent_id',j.agent_id,'workspace_id',j.workspace_id,
      'user_id',j.user_id,'agent_owner_user_id',j.agent_owner_user_id,'message',j.prompt,'state',j.state,'attempt',j.attempt,'version',j.version,
      'created_at',j.created_at,'started_at',a.started_at,'schedule_notification',s.notification,'ended_at',j.ended_at,'failure_code',j.failure_code,'failure_message',j.failure_message,'request_message_id',d.request_message_id,
      'published_room_message_id',j.published_room_message_id,'snapshot',p.snapshot,'revision',p.revision,
      'commands',coalesce((SELECT jsonb_agg(jsonb_build_object('request_id',q.request_id,'text',q.message,'state',q.state,'position',q.output_position)
        ORDER BY q.output_position NULLS LAST,q.ordinal) FROM public.execution_steering q WHERE q.job_id=j.id AND q.attempt=j.attempt),'[]'::jsonb),
      'requires_review',EXISTS(SELECT 1 FROM public.execution_tool_calls t WHERE t.job_id=j.id AND t.modifies
        AND (t.state='dispatched' OR t.result->>'status'='uncertain') AND NOT EXISTS(
          SELECT 1 FROM public.execution_review_acknowledgements a WHERE a.job_id=t.job_id AND a.attempt=t.attempt)))
      FROM public.execution_jobs j JOIN public.execution_dispatch d ON d.job_id=j.id AND d.kind='room-cloud'
      LEFT JOIN public.execution_attempts a ON a.job_id=j.id AND a.attempt=j.attempt
      LEFT JOIN public.room_relay_calls h ON h.child_job_id=j.id
      LEFT JOIN public.execution_schedule_runs s ON s.job_id=coalesce(h.root_job_id,j.id)
      LEFT JOIN public.execution_progress p ON p.job_id=j.id AND p.attempt=j.attempt
      WHERE j.room_id=target_room AND j.organization_id=current_setting('synbeat.organization_id',true)
        AND (target_job IS NULL OR j.id=target_job) ORDER BY (j.state IN ('queued','leased','retry_wait','running','cancel_requested')) DESC,coalesce(j.ended_at,j.created_at) DESC,j.id DESC LIMIT batch_size;
  END $$;


CREATE FUNCTION public.synbeat_room_workspace_unsettled(target_workspace text, except_job text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT public.synbeat_workspace_access(target_workspace) AND EXISTS(
      SELECT 1 FROM public.execution_jobs j JOIN public.execution_tool_calls t ON t.job_id=j.id
      WHERE j.organization_id=current_setting('synbeat.organization_id',true) AND j.workspace_id=target_workspace AND j.room_id IS NOT NULL
        AND j.id IS DISTINCT FROM except_job AND t.modifies
        AND (t.result->>'status'='uncertain' OR (t.state='dispatched'
          AND (j.state<>'running' OR j.lease_expires_at IS NULL OR j.lease_expires_at<=clock_timestamp())))
        AND NOT EXISTS(SELECT 1 FROM public.execution_review_acknowledgements a WHERE a.job_id=t.job_id AND a.attempt=t.attempt));
  $$;


CREATE FUNCTION public.synbeat_runtime_admin() RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT EXISTS(SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
      WHERE m.organization_id=current_setting('synbeat.organization_id',true)
        AND m.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer
        AND m.status='active' AND u.status='active' AND m.role IN ('owner','admin'));
  $$;


CREATE FUNCTION public.synbeat_runtime_inventory(kind text, entry text, workspace text, batch integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE org TEXT:=current_setting('synbeat.organization_id',true); result JSONB;
  BEGIN
    IF NOT public.synbeat_runtime_admin() OR batch IS NULL OR batch NOT BETWEEN 1 AND 200 THEN RETURN NULL; END IF;
    IF kind='hosts' OR kind='workstations' THEN
      SELECT coalesce(jsonb_agg(to_jsonb(s)),'[]') INTO result FROM (
        SELECT n.id AS runtime_host_id,n.id AS workstation_id,n.device_id,n.organization_id,n.name,u.username AS owner_user,
          m.id AS owner_membership_id,n.capabilities->>'platform' AS platform,'desktop' AS device_type,
          n.name AS hostname,'' AS app_version,coalesce(n.capabilities->'harnesses','[]') AS capabilities,
          n.capabilities->>'remoteToolExecution'='1' AS remote_dispatch_enabled,n.revoked_at IS NULL AS approved,
          n.heartbeat_at>clock_timestamp()-interval '45 seconds' AND n.revoked_at IS NULL
            AND n.membership_version=m.access_version AND n.user_token_version=u.token_version AS online,
          n.heartbeat_at AS last_heartbeat,
          (SELECT count(DISTINCT g.agent_id) FROM public.device_workspace_grants g WHERE g.node_id=n.id AND g.enabled AND g.node_epoch=n.epoch) AS agent_endpoint_count,
          (SELECT count(*) FROM public.execution_jobs j WHERE j.organization_id=org AND j.authorization_snapshot->>'deviceNodeId'=n.id
            AND j.state IN ('leased','running','cancel_requested')) AS active_task_count,
          '[]'::jsonb AS mounts
        FROM public.execution_devices n JOIN public.users u ON u.id=n.user_id
        JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id
        WHERE n.organization_id=org AND m.status='active' AND u.status='active'
          AND (workspace IS NULL OR EXISTS(SELECT 1 FROM public.session_execution_settings s
            JOIN public.device_workspace_grants dg ON dg.id=s.device_grant_id WHERE s.organization_id=org
              AND s.workspace_id=workspace AND s.enabled AND dg.node_id=n.id AND dg.enabled AND dg.node_epoch=n.epoch))
        ORDER BY n.name,n.id LIMIT batch
      ) s;
    ELSIF kind='mounts' THEN
      IF NOT EXISTS(SELECT 1 FROM public.execution_devices n WHERE n.organization_id=org AND n.id=entry) THEN RETURN NULL; END IF;
      SELECT coalesce(jsonb_agg(to_jsonb(s)),'[]') INTO result FROM (
        SELECT g.id AS mount_id,g.id AS mount_key,g.id AS workspace_id,n.id AS runtime_host_id,g.workspace_name AS label,'local' AS kind,
          CASE WHEN g.read_only THEN 'read' ELSE 'write' END AS access_mode,'[]'::jsonb AS capabilities,NULL::TEXT AS root_fingerprint,
          CASE WHEN NOT g.enabled OR n.revoked_at IS NOT NULL OR g.node_epoch<>n.epoch OR m.status<>'active' OR u.status<>'active'
            OR n.membership_version<>m.access_version OR n.user_token_version<>u.token_version THEN 'revoked'
            WHEN n.heartbeat_at>clock_timestamp()-interval '45 seconds' THEN 'active' ELSE 'offline' END AS status,
          g.enabled AND n.revoked_at IS NULL AND g.node_epoch=n.epoch AND m.status='active' AND u.status='active'
            AND n.membership_version=m.access_version AND n.user_token_version=u.token_version
            AND n.heartbeat_at>clock_timestamp()-interval '45 seconds' AS online,n.heartbeat_at AS last_seen
        FROM public.device_workspace_grants g JOIN public.execution_devices n ON n.id=g.node_id
        JOIN public.users u ON u.id=n.user_id JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id
        WHERE n.organization_id=org AND n.id=entry ORDER BY g.workspace_name,g.id LIMIT batch
      ) s;
    ELSIF kind='endpoints' THEN
      SELECT coalesce(jsonb_agg(to_jsonb(s)),'[]') INTO result FROM (
        SELECT DISTINCT ON (n.id,a.id) n.id||':'||a.id AS agent_endpoint_id,n.id AS workstation_id,m.id AS owner_membership_id,
          n.organization_id,a.id AS local_agent_id,a.name,a.harness_kind AS kind,coalesce(n.capabilities->'harnesses','[]') AS capabilities,
          true AS enabled,n.heartbeat_at>clock_timestamp()-interval '45 seconds' AS online,n.heartbeat_at AS last_seen
        FROM public.device_workspace_grants g JOIN public.execution_devices n ON n.id=g.node_id
        JOIN public.agents a ON a.id=g.agent_id AND a.user_id=g.user_id AND a.organization_id=g.organization_id
        JOIN public.users u ON u.id=n.user_id JOIN public.memberships m ON m.organization_id=n.organization_id AND m.user_id=n.user_id
        WHERE n.organization_id=org AND (entry IS NULL OR n.id=entry) AND g.enabled AND g.node_epoch=n.epoch AND n.revoked_at IS NULL
          AND n.membership_version=m.access_version AND n.user_token_version=u.token_version AND m.status='active' AND u.status='active'
        ORDER BY n.id,a.id LIMIT batch
      ) s;
    ELSIF kind='catalog-usage' THEN
      IF NOT EXISTS(SELECT 1 FROM public.execution_jobs j WHERE j.organization_id=org AND j.id=entry) THEN RETURN NULL; END IF;
      SELECT coalesce(jsonb_agg(to_jsonb(s)),'[]') INTO result FROM (
        SELECT row_number() OVER(ORDER BY g.attempt,v.kind,v.item->>'id')::integer AS id,
          j.id AS runtime_run_id,j.session_id,j.agent_id,j.workspace_id,v.item->>'id' AS catalog_item_id,
          v.item->>'version' AS version,v.kind AS usage_type,g.issued_at AS created_at
        FROM public.execution_jobs j JOIN public.execution_tool_grants g ON g.job_id=j.id
        CROSS JOIN LATERAL (
          SELECT 'skill' AS kind,item FROM jsonb_array_elements(g.payload->'skills') item
          UNION ALL SELECT 'mcp',item FROM jsonb_array_elements(g.payload->'mcps') item
        ) v WHERE j.organization_id=org AND j.id=entry ORDER BY g.attempt,v.kind,v.item->>'id' LIMIT batch
      ) s;
    END IF;
    RETURN result;
  END $$;


CREATE FUNCTION public.synbeat_runtime_operations(kind text, entry text, wanted_workspace text, wanted_state text, batch integer) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NOT public.synbeat_runtime_admin() OR batch IS NULL OR batch NOT BETWEEN 1 AND 200 THEN RETURN NULL; END IF;
    DECLARE org TEXT:=current_setting('synbeat.organization_id',true); result JSONB;
    BEGIN
      IF kind='overview' THEN
        SELECT jsonb_build_object(
          'running_count',count(*) FILTER (WHERE j.state IN ('leased','running','cancel_requested')),
          'recent_failure_count',count(*) FILTER (WHERE j.state IN ('failed','interrupted') AND j.ended_at>=clock_timestamp()-interval '1 day'),
          'recent_starts_per_minute',count(*) FILTER (WHERE j.created_at>=clock_timestamp()-interval '1 minute'))
          INTO result FROM public.execution_jobs j WHERE j.organization_id=org;
        RETURN result||jsonb_build_object('workspace_running',coalesce((
          SELECT jsonb_agg(to_jsonb(s)) FROM (SELECT j.workspace_id,count(*) FROM public.execution_jobs j
            WHERE j.organization_id=org AND j.state IN ('leased','running','cancel_requested') GROUP BY j.workspace_id ORDER BY j.workspace_id LIMIT 200) s
        ),'[]'::jsonb));
      ELSIF kind='runs' THEN
        SELECT coalesce(jsonb_agg(to_jsonb(s)),'[]') INTO result FROM (
          SELECT j.id AS run_id,j.id AS task_id,j.organization_id,j.agent_id,j.workspace_id,j.session_id,j.state,j.attempt,
            j.created_at AS started_at,j.ended_at,j.failure_code,j.failure_message,j.lease_expires_at AS timeout_at
            FROM public.execution_jobs j WHERE j.organization_id=org AND (wanted_workspace IS NULL OR j.workspace_id=wanted_workspace)
              AND (wanted_state IS NULL OR j.state=wanted_state) ORDER BY j.created_at DESC,j.id LIMIT batch
        ) s;
      ELSIF kind='tool-calls' THEN
        IF NOT EXISTS(SELECT 1 FROM public.execution_jobs j WHERE j.organization_id=org AND j.id=entry) THEN RETURN NULL; END IF;
        SELECT coalesce(jsonb_agg(to_jsonb(s)),'[]') INTO result FROM (
          SELECT row_number() OVER(ORDER BY c.attempt,c.created_at,c.id) AS id,c.id AS tool_call_id,c.job_id AS runtime_run_id,
            CASE WHEN c.state='done' THEN 'toolResult' ELSE 'toolCall' END AS role,
            c.call->'operation'->>'operation' AS tool_name,coalesce(c.result->>'status',c.state) AS content,
            coalesce(c.result->>'status','') IN ('error','failed','uncertain','cancelled') AS is_error,c.created_at
          FROM public.execution_tool_calls c WHERE c.organization_id=org AND c.job_id=entry
          ORDER BY c.attempt,c.created_at,c.id LIMIT batch
        ) s;
      ELSIF kind='model-requests' THEN
        IF NOT EXISTS(SELECT 1 FROM public.execution_jobs j WHERE j.organization_id=org AND j.id=entry) THEN RETURN NULL; END IF;
        SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY attempt,seq),'[]') INTO result FROM (
          SELECT attempt,seq,http_status,error_code,error_message,created_at
          FROM public.execution_model_requests WHERE organization_id=org AND job_id=entry ORDER BY attempt,seq LIMIT batch
        ) s;
      END IF;
      RETURN result;
    END;
  END $$;


CREATE FUNCTION public.synbeat_schedule_history(plan_id text) RETURNS SETOF jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT jsonb_build_object('id',r.id,'job_id',r.job_id,'status',CASE WHEN j.state IN ('leased','retry_wait') THEN 'queued'
      WHEN j.state='cancel_requested' THEN 'running' ELSE coalesce(j.state,CASE WHEN r.status='blocked' THEN 'failed' ELSE r.status END) END,
      'session_id',j.session_id,'runtime_run_id',j.published_run_id,'result_text',coalesce(k.summary,CASE WHEN r.notification='always' THEN left(p.snapshot->>'output',16000) END,''),
      'outcome',CASE WHEN j.state='completed' THEN k.outcome END,
      'error',coalesce(j.failure_code,r.reason),'queued_at',r.queued_at,'scheduled_at',r.scheduled_at,'started_at',a.started_at,'completed_at',j.ended_at)
    FROM public.execution_schedules s JOIN public.execution_schedule_runs r ON r.schedule_id=s.id
      LEFT JOIN public.execution_jobs j ON j.id=r.job_id LEFT JOIN public.execution_attempts a ON a.job_id=j.id AND a.attempt=j.attempt
      LEFT JOIN public.execution_schedule_checks k ON k.job_id=j.id AND k.attempt=j.attempt
      LEFT JOIN public.execution_progress p ON p.job_id=j.id AND p.attempt=j.attempt
    WHERE s.id=plan_id AND s.organization_id=current_setting('synbeat.organization_id',true)
      AND EXISTS(SELECT 1 FROM public.memberships m JOIN public.users u ON u.id=m.user_id
        WHERE m.organization_id=s.organization_id AND m.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer AND m.status='active' AND u.status='active')
      AND (s.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer OR (s.room_id IS NOT NULL AND public.synbeat_workspace_access(s.workspace_id,'read')))
    ORDER BY r.queued_at DESC,r.id DESC LIMIT 30
  $$;


CREATE FUNCTION public.synbeat_schedule_scopes(batch_size integer) RETURNS TABLE(organization_id text, user_id integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF batch_size IS NULL OR batch_size<1 OR batch_size>64 THEN RAISE EXCEPTION 'invalid_schedule_batch'; END IF;
    RETURN QUERY SELECT s.organization_id,s.user_id FROM public.execution_schedules s
      JOIN public.users u ON u.id=s.user_id AND u.status='active'
      JOIN public.memberships m ON m.organization_id=s.organization_id AND m.user_id=s.user_id AND m.status='active'
      WHERE s.enabled AND s.next_run_at<=clock_timestamp()
      GROUP BY s.organization_id,s.user_id ORDER BY min(s.next_run_at),s.organization_id,s.user_id LIMIT batch_size;
  END $$;


CREATE FUNCTION public.synbeat_schedule_scopes(batch_size integer, cloud_available boolean) RETURNS TABLE(organization_id text, user_id integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF batch_size IS NULL OR batch_size<1 OR batch_size>64 OR cloud_available IS NULL THEN RAISE EXCEPTION 'invalid_schedule_batch'; END IF;
    RETURN QUERY SELECT s.organization_id,s.user_id FROM public.execution_schedules s
      JOIN public.users u ON u.id=s.user_id AND u.status='active'
      JOIN public.memberships m ON m.organization_id=s.organization_id AND m.user_id=s.user_id AND m.status='active'
      WHERE s.enabled AND s.next_run_at<=clock_timestamp() AND (cloud_available OR s.authorization_snapshot ? 'deviceNodeId')
      GROUP BY s.organization_id,s.user_id ORDER BY min(s.next_run_at),s.organization_id,s.user_id LIMIT batch_size;
  END $$;


CREATE FUNCTION public.synbeat_start_workflow_authorizations() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF OLD.state<>'open' OR NEW.state<>'running' OR NEW.user_id<>nullif(current_setting('synbeat.user_id',true),'')::integer
    THEN RAISE EXCEPTION 'workflow_authorizations_are_frozen' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_stop_tool_attempt(job text, try_number integer, reason text) RETURNS void
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    -- Private helper; its callers already hold the canonical job lock.
    UPDATE public.execution_tool_grants SET status='revoked' WHERE job_id=job AND attempt=try_number AND status='issued';
    UPDATE public.execution_tool_calls SET result=jsonb_build_object('version',1,'id',id,'digest',call_digest,
      'status',CASE WHEN state='dispatched' AND modifies THEN 'uncertain' ELSE 'denied' END,'error',reason),state='done',finished_at=clock_timestamp()
      WHERE job_id=job AND attempt=try_number AND state<>'done';
  END $$;


CREATE FUNCTION public.synbeat_supersede_queued_mentions(target_key text, keep_job text) RETURNS integer
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE changed INTEGER:=0;
  BEGIN
    IF target_key IS NULL OR keep_job IS NULL THEN RETURN 0; END IF;
    UPDATE public.execution_jobs SET state='cancelled',failure_code='mention_superseded',
      lease_owner=NULL,lease_token_hash=NULL,lease_expires_at=NULL,ended_at=clock_timestamp(),
      version=version+1,updated_at=clock_timestamp()
    WHERE organization_id=nullif(current_setting('synbeat.organization_id',true),'')
      AND concurrency_key=target_key AND id<>keep_job AND state='queued' AND attempt=0
      AND retry_of IS NULL AND work_delegation_id IS NULL AND request_id LIKE 'chat:%'
      AND EXISTS(SELECT 1 FROM public.execution_dispatch d JOIN public.team_room_messages m ON m.id=d.request_message_id
        WHERE d.job_id=execution_jobs.id AND d.kind='room-cloud' AND m.sender_type='human' AND m.relay_intent IS NULL);
    GET DIAGNOSTICS changed=ROW_COUNT;
    RETURN changed;
  END $$;


CREATE FUNCTION public.synbeat_task_inbox_event() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF TG_OP='UPDATE' THEN IF OLD.read_at IS NOT DISTINCT FROM NEW.read_at THEN RETURN NEW; END IF; END IF;
    INSERT INTO public.hub_event_outbox(organization_id,workspace_id,room_id,audience_user_id,kind,payload)
      SELECT NEW.organization_id,r.workspace_id,NEW.room_id,NEW.user_id,'notification.changed',
        jsonb_build_object('type','notification.changed','organization_id',NEW.organization_id,'room_id',NEW.room_id)
      FROM public.team_rooms r WHERE r.id=NEW.room_id;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_task_notification() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE run public.workflow_runs%ROWTYPE; station JSONB;
  BEGIN
    IF NEW.state<>'ready' THEN RETURN NEW; END IF;
    IF TG_OP='UPDATE' THEN IF OLD.state='ready' THEN RETURN NEW; END IF; END IF;
    SELECT * INTO run FROM public.workflow_runs WHERE id=NEW.workflow_id;
    SELECT s INTO station FROM jsonb_array_elements(run.graph->'stations') s WHERE s->>'id'=NEW.station_id;
    IF station->>'type' NOT IN('human_task','approval_task') OR run.state<>'running' THEN RETURN NEW; END IF;
    INSERT INTO public.notification_inbox(organization_id,room_id,user_id,task_node_id,task_kind,task_body)
      SELECT NEW.organization_id,run.room_id,u.id,NEW.id,
        CASE WHEN station->>'type'='approval_task' THEN 'task_review'
          WHEN (NEW.round-1)%10>0 THEN 'task_rework' ELSE 'task_assigned' END,
        left(coalesce(station->>'name',NEW.station_id)||CASE WHEN NEW.result='' THEN '' ELSE '：'||NEW.result END,500)
      FROM public.workspace_members wm JOIN public.memberships m ON m.organization_id=wm.organization_id AND m.user_id=wm.user_id
      JOIN public.users u ON u.id=wm.user_id
      WHERE wm.workspace_id=NEW.workspace_id AND wm.organization_id=NEW.organization_id
        AND wm.status='active' AND wm.role<>'viewer' AND m.status='active' AND u.status='active' AND wm.membership_version=m.access_version
        AND ((station->>'type'='human_task' AND u.id=NEW.assignee_user_id)
          OR (station->>'type'='approval_task' AND public.synbeat_workflow_reviewer(NEW.workflow_id,NEW.station_id,u.id)))
      ON CONFLICT(task_node_id,user_id) DO NOTHING;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_team_delegation_active(delegation text, team text) RETURNS boolean
    LANGUAGE sql
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT EXISTS(SELECT 1 FROM public.work_assistant_delegations d JOIN public.team_rooms r ON r.id=d.target_team_id
      JOIN public.workspaces w ON w.id=r.workspace_id WHERE d.id=delegation AND r.id=team AND r.conversation_kind='agent_team'
      AND r.created_by_user_id=d.user_id AND w.status='active' AND public.synbeat_workspace_access(w.id,'write')
      AND d.submitted_at IS NULL AND public.synbeat_delegation_source_active(d.node_id,d.node_version)
      AND EXISTS(SELECT 1 FROM public.workspace_members m WHERE m.workspace_id=d.workspace_id AND m.user_id=d.user_id AND m.version=d.membership_version));
  $$;


CREATE FUNCTION public.synbeat_team_member_blocker(target text, team text, exclusive boolean) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE org TEXT:=nullif(current_setting('synbeat.organization_id',true),''); actor INTEGER:=nullif(current_setting('synbeat.user_id',true),'')::integer;
  BEGIN
    IF NOT EXISTS(SELECT 1 FROM public.agents a JOIN public.memberships m ON m.organization_id=a.organization_id AND m.user_id=a.user_id
      JOIN public.users u ON u.id=m.user_id WHERE a.id=target AND a.organization_id=org AND a.user_id=actor AND m.status='active' AND u.status='active')
      OR NOT EXISTS(SELECT 1 FROM public.team_rooms r WHERE r.id=team AND r.organization_id=org AND r.created_by_user_id=actor AND r.conversation_kind='agent_team')
      THEN RAISE EXCEPTION 'team_member_denied' USING ERRCODE='42501'; END IF;
    IF EXISTS(SELECT 1 FROM public.execution_jobs j WHERE j.organization_id=org AND j.agent_id=target
      AND (exclusive OR j.room_id=team) AND j.state IN ('queued','retry_wait','leased','running','cancel_requested')) THEN RETURN 'busy'; END IF;
    IF exclusive AND EXISTS(SELECT 1 FROM public.team_room_agents a JOIN public.workspaces w ON w.id=a.workspace_id
      WHERE a.organization_id=org AND a.agent_id=target AND a.room_id<>team AND a.status='active' AND w.status='active') THEN RETURN 'other_room'; END IF;
    RETURN NULL;
  END $$;


CREATE FUNCTION public.synbeat_tool_grant_actor(org text, job text, try_number integer, digest text) RETURNS integer
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT g.user_id FROM public.execution_tool_grants g JOIN public.execution_jobs j ON j.id=g.job_id
      JOIN public.memberships m ON m.organization_id=j.organization_id AND m.user_id=j.user_id JOIN public.users u ON u.id=m.user_id
      WHERE g.organization_id=org AND g.job_id=job AND g.attempt=try_number
        AND g.status='issued'
        AND ((g.payload_digest=digest AND g.issued_at<=statement_timestamp() AND g.expires_at>statement_timestamp())
          OR (g.previous_payload_digest=digest AND g.previous_expires_at>statement_timestamp()))
        AND j.attempt=g.attempt AND j.state='running' AND j.lease_expires_at>statement_timestamp()
        AND m.status='active' AND m.access_version=j.membership_version AND u.status='active';
  $$;


CREATE FUNCTION public.synbeat_validate_schedule_suppression() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.publication_suppressed AND NOT EXISTS(
      SELECT 1 FROM public.execution_schedule_runs r WHERE r.notification='changes'
      AND (r.job_id=NEW.id OR r.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=NEW.id))
      AND (r.job_id<>NEW.id OR NEW.state<>'completed' OR EXISTS(SELECT 1 FROM public.execution_schedule_checks k
        WHERE k.job_id=NEW.id AND k.attempt=NEW.attempt AND NOT k.notify))) THEN
      RAISE EXCEPTION 'invalid_silent_publication';
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_work_item_archive_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.archived_at IS DISTINCT FROM OLD.archived_at AND NOT EXISTS(
      SELECT 1 FROM public.workflow_runs w WHERE w.id=NEW.workflow_id AND w.state IN ('done','cancelled'))
    THEN RAISE EXCEPTION 'work_must_finish_before_archive' USING ERRCODE='23514'; END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_workflow_delivery_committed() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NOT EXISTS(SELECT 1 FROM public.workflow_nodes n WHERE n.id=NEW.node_id
      AND ((NEW.source_job_id IS NULL AND n.assignee_user_id=NEW.user_id) OR (NEW.source_job_id IS NOT NULL AND n.user_id=NEW.user_id AND n.assignee_user_id IS NULL))
      AND n.state='completed' AND n.version=NEW.node_version+1)
      OR (SELECT count(*)>100 OR sum(size)>104857600 FROM public.workflow_delivery_files WHERE node_id=NEW.node_id)
    THEN RAISE EXCEPTION 'workflow_delivery_not_committed' USING ERRCODE='23514'; END IF;
    RETURN NULL;
  END $$;


CREATE FUNCTION public.synbeat_workflow_inputs_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF TG_OP='INSERT' THEN
      IF NEW.input_file_ids IS NULL THEN RETURN NEW; END IF;
      IF NEW.state<>'ready' OR NEW.job_id IS NOT NULL THEN RAISE EXCEPTION 'workflow_inputs_require_activation' USING ERRCODE='23514'; END IF;
    ELSE
      IF NEW.input_file_ids IS NOT DISTINCT FROM OLD.input_file_ids THEN RETURN NEW; END IF;
      IF OLD.input_file_ids IS NOT NULL OR OLD.state NOT IN ('waiting','ready') OR OLD.job_id IS NOT NULL THEN
        RAISE EXCEPTION 'workflow_inputs_are_immutable' USING ERRCODE='23514'; END IF;
    END IF;
    IF NEW.input_file_ids IS NULL OR cardinality(NEW.input_file_ids)>100 OR array_ndims(NEW.input_file_ids)>1
      OR NOT EXISTS(SELECT 1 FROM public.workflow_runs r WHERE r.id=NEW.workflow_id AND r.state IN ('running','paused')) THEN
      RAISE EXCEPTION 'workflow_inputs_are_immutable' USING ERRCODE='23514';
    END IF;
    IF cardinality(NEW.input_file_ids)<>(SELECT count(DISTINCT f.id) FROM public.workflow_delivery_files f
      JOIN public.workflow_nodes n ON n.id=f.node_id AND n.state='completed'
      WHERE f.id=ANY(NEW.input_file_ids) AND f.organization_id=NEW.organization_id AND f.workspace_id=NEW.workspace_id
        AND f.workflow_id=NEW.workflow_id AND f.node_id<>NEW.id)
      OR (SELECT coalesce(sum(size),0)>104857600 FROM public.workflow_delivery_files WHERE id=ANY(NEW.input_file_ids)) THEN
      RAISE EXCEPTION 'invalid_workflow_input_sources' USING ERRCODE='23514';
    END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_workflow_job_deadline(job text) RETURNS timestamp with time zone
    LANGUAGE sql
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT n.deadline_at FROM public.workflow_nodes n WHERE n.job_id=job OR n.job_id=(SELECT root_job_id FROM public.room_relay_calls WHERE child_job_id=job)
    ORDER BY n.deadline_at LIMIT 1
  $$;


CREATE FUNCTION public.synbeat_workflow_reviewer(flow_id text, station_id text, actor integer) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT EXISTS(SELECT 1 FROM public.workflow_runs w,
      jsonb_array_elements(w.graph->'stations') s,
      jsonb_array_elements_text(coalesce(s#>'{approval_policy,approvers}',jsonb_build_array(s->>'actor_user'))) reviewer
      JOIN public.users u ON u.username=reviewer AND u.id=actor AND u.status='active'
      JOIN public.memberships m ON m.user_id=u.id AND m.status='active'
      WHERE w.id=flow_id AND s->>'id'=station_id AND s->>'type'='approval_task'
        AND m.organization_id=w.organization_id
        AND (w.authorizations#>>ARRAY['humans',reviewer,'id'])::integer=actor
        AND (w.authorizations#>>ARRAY['humans',reviewer,'epoch'])::integer=m.access_version)
  $$;


CREATE FUNCTION public.synbeat_workflow_scopes(batch_size integer) RETURNS TABLE(organization_id text, user_id integer)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF batch_size IS NULL OR batch_size<1 OR batch_size>64 THEN RAISE EXCEPTION 'invalid_workflow_batch'; END IF;
    RETURN QUERY SELECT w.organization_id,w.user_id FROM public.workflow_runs w
      JOIN public.users u ON u.id=w.user_id AND u.status='active'
      JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id AND m.status='active'
      WHERE w.state='running' AND w.next_check_at<=clock_timestamp()
      GROUP BY w.organization_id,w.user_id ORDER BY min(w.next_check_at),w.organization_id,w.user_id LIMIT batch_size;
  END $$;


CREATE FUNCTION public.synbeat_working_copy_path_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $_$
  DECLARE parts TEXT[]:=string_to_array(NEW.path,'/');
  BEGIN
    IF cardinality(parts)>30 OR position(chr(92) IN NEW.path)>0 OR NEW.path ~ '[[:cntrl:]:]' OR
      position('*' IN NEW.path)>0 OR position('?' IN NEW.path)>0 OR position('[' IN NEW.path)>0 OR position(']' IN NEW.path)>0 OR
      EXISTS(SELECT 1 FROM unnest(parts) p WHERE p IN('','.','..') OR left(p,1)='.' OR p ~ '[. ]$') OR
      EXISTS(SELECT 1 FROM public.execution_working_copy_files f WHERE f.job_id=NEW.job_id AND f.attempt=NEW.attempt AND
        (left(lower(f.path),length(NEW.path)+1)=lower(NEW.path)||'/' OR left(lower(NEW.path),length(f.path)+1)=lower(f.path)||'/'))
      THEN RAISE EXCEPTION 'invalid_working_copy_path' USING ERRCODE='23514';END IF;
    RETURN NEW;
  END $_$;


CREATE FUNCTION public.synbeat_working_copy_publication_guard() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  BEGIN
    IF NEW.state='completed' AND EXISTS(SELECT 1 FROM public.workflow_nodes n JOIN public.workflow_runs w ON w.id=n.workflow_id,
      LATERAL jsonb_array_elements(w.graph->'stations') s WHERE n.job_id=NEW.id AND s->>'id'=n.station_id AND s ? 'working_files')
      AND NOT EXISTS(SELECT 1 FROM public.execution_working_copies b WHERE b.job_id=NEW.id AND b.attempt=NEW.attempt AND b.status='ready')
      THEN RAISE EXCEPTION 'working_copy_baseline_missing' USING ERRCODE='23514';END IF;
    RETURN NEW;
  END $$;


CREATE FUNCTION public.synbeat_working_copy_sealed() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'pg_catalog'
    AS $$
  DECLARE selected JSONB;expected INTEGER;
  BEGIN
    SELECT s->'working_files' INTO selected FROM public.workflow_runs w JOIN public.workflow_nodes n ON n.workflow_id=w.id,
      LATERAL jsonb_array_elements(w.graph->'stations') s WHERE n.id=NEW.node_id AND s->>'id'=n.station_id AND s->>'type'='agent_task';
    IF selected IS NULL OR jsonb_typeof(selected)<>'array' THEN RAISE EXCEPTION 'working_copy_selection_missing' USING ERRCODE='23514';END IF;
    expected:=jsonb_array_length(selected);
    IF expected NOT BETWEEN 1 AND 100 OR NOT EXISTS(SELECT 1 FROM public.execution_working_copies WHERE job_id=NEW.job_id AND attempt=NEW.attempt AND status='ready') OR
      (SELECT count(*)<>expected OR coalesce(sum(base_size),0)>104857600 FROM public.execution_working_copy_files WHERE job_id=NEW.job_id AND attempt=NEW.attempt) OR
      EXISTS(SELECT 1 FROM public.execution_working_copy_files f WHERE f.job_id=NEW.job_id AND f.attempt=NEW.attempt AND NOT selected ? f.path)
      THEN RAISE EXCEPTION 'invalid_working_copy_baseline' USING ERRCODE='23514';END IF;
    RETURN NULL;
  END $$;


CREATE FUNCTION public.synbeat_workspace_access(target text, minimum_role text DEFAULT 'read'::text) RETURNS boolean
    LANGUAGE sql STABLE
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT EXISTS (SELECT 1 FROM public.workspace_members w
      JOIN public.memberships m ON m.organization_id=w.organization_id AND m.user_id=w.user_id
      JOIN public.users u ON u.id=m.user_id
      WHERE w.workspace_id=target AND w.organization_id=nullif(current_setting('synbeat.organization_id',true),'')
        AND w.user_id=nullif(current_setting('synbeat.user_id',true),'')::integer AND w.status='active'
        AND m.status='active' AND u.status='active' AND w.membership_version=m.access_version
        AND (minimum_role='read' OR (minimum_role='write' AND w.role<>'viewer') OR (minimum_role='manage' AND w.role IN ('owner','manager'))))
  $$;


CREATE FUNCTION public.synbeat_workspace_fence_busy(resource text, mode text) RETURNS boolean
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'pg_catalog'
    AS $$
    SELECT EXISTS(SELECT 1 FROM public.execution_workspace_fences WHERE organization_id=current_setting('synbeat.organization_id',true)
      AND resource_key=resource AND released_at IS NULL
      AND (mode='write' OR access='write' OR (mode='read' AND access='shared-write') OR (mode='shared-write' AND access='read'))) OR
      EXISTS(SELECT 1 FROM public.work_change_sets WHERE organization_id=current_setting('synbeat.organization_id',true)
      AND 'workspace:'||workspace_id=resource AND status IN('applying','rolling_back'));
  $$;




CREATE TABLE public.agent_catalog_bindings (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    owner_user_id integer NOT NULL,
    agent_id text NOT NULL,
    item_id text NOT NULL,
    version_id text NOT NULL,
    review_revision integer NOT NULL,
    catalog_epoch integer NOT NULL,
    install_grant_id uuid NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    grant_id uuid DEFAULT gen_random_uuid() NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT agent_catalog_bindings_catalog_epoch_check CHECK ((catalog_epoch > 0)),
    CONSTRAINT agent_catalog_bindings_review_revision_check CHECK ((review_revision > 0)),
    CONSTRAINT agent_catalog_bindings_revision_check CHECK ((revision > 0))
);

ALTER TABLE ONLY public.agent_catalog_bindings FORCE ROW LEVEL SECURITY;


CREATE TABLE public.agent_homes (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    agent_id text NOT NULL,
    lifecycle_state text NOT NULL,
    state jsonb NOT NULL,
    version integer NOT NULL,
    sleep_reason text NOT NULL,
    slept_at timestamp with time zone,
    woke_at timestamp with time zone NOT NULL,
    last_wake_reason text NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT agent_homes_last_wake_reason_check CHECK ((char_length(last_wake_reason) <= 1024)),
    CONSTRAINT agent_homes_lifecycle_state_check CHECK ((lifecycle_state = ANY (ARRAY['awake'::text, 'sleeping'::text]))),
    CONSTRAINT agent_homes_sleep_reason_check CHECK ((char_length(sleep_reason) <= 1024)),
    CONSTRAINT agent_homes_state_check CHECK (((jsonb_typeof(state) = 'object'::text) AND (octet_length((state)::text) <= 262144))),
    CONSTRAINT agent_homes_version_check CHECK ((version > 0)),
    CONSTRAINT retired_agent_home_awake CHECK ((lifecycle_state = 'awake'::text))
);

ALTER TABLE ONLY public.agent_homes FORCE ROW LEVEL SECURITY;


CREATE TABLE public.agent_memories (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    agent_id text NOT NULL,
    content text NOT NULL,
    version integer NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT agent_memories_content_check CHECK ((octet_length(content) <= 262144)),
    CONSTRAINT agent_memories_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.agent_memories FORCE ROW LEVEL SECURITY;


CREATE TABLE public.agent_memory_versions (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    agent_id text NOT NULL,
    version integer NOT NULL,
    content text NOT NULL,
    source text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    legacy_source jsonb,
    CONSTRAINT agent_memory_versions_content_check CHECK ((octet_length(content) <= 262144)),
    CONSTRAINT agent_memory_versions_legacy_source_check CHECK (((legacy_source IS NULL) OR ((jsonb_typeof(legacy_source) = 'object'::text) AND (octet_length((legacy_source)::text) <= 524288)))),
    CONSTRAINT agent_memory_versions_source_check CHECK (((octet_length(source) >= 1) AND (octet_length(source) <= 256))),
    CONSTRAINT agent_memory_versions_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.agent_memory_versions FORCE ROW LEVEL SECURITY;


CREATE TABLE public.agent_model_bindings (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    agent_id text NOT NULL,
    binding_id uuid DEFAULT gen_random_uuid() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    provider_id text NOT NULL,
    provider_organization_id text NOT NULL,
    model text NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT agent_model_bindings_model_check CHECK (((octet_length(model) >= 1) AND (octet_length(model) <= 256))),
    CONSTRAINT agent_model_bindings_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.agent_model_bindings FORCE ROW LEVEL SECURITY;


CREATE TABLE public.agent_portable_skill_bindings (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    organization_id text NOT NULL,
    owner_user_id integer NOT NULL,
    agent_id text NOT NULL,
    item_id text NOT NULL,
    version_id text NOT NULL,
    review_revision integer NOT NULL,
    catalog_epoch integer NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    grant_id uuid DEFAULT gen_random_uuid() NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT agent_portable_skill_bindings_catalog_epoch_check CHECK ((catalog_epoch > 0)),
    CONSTRAINT agent_portable_skill_bindings_review_revision_check CHECK ((review_revision > 0)),
    CONSTRAINT agent_portable_skill_bindings_revision_check CHECK ((revision > 0))
);

ALTER TABLE ONLY public.agent_portable_skill_bindings FORCE ROW LEVEL SECURITY;


CREATE TABLE public.agent_routine_runs (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    routine_id text NOT NULL,
    trigger_key text NOT NULL,
    event_id bigint,
    event_action text,
    available_at timestamp with time zone NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    state text DEFAULT 'pending'::text NOT NULL,
    job_id text,
    CONSTRAINT agent_routine_runs_check CHECK (((state = 'queued'::text) = (job_id IS NOT NULL))),
    CONSTRAINT agent_routine_runs_check1 CHECK (((event_id IS NULL) = (event_action IS NULL))),
    CONSTRAINT agent_routine_runs_state_check CHECK ((state = ANY (ARRAY['pending'::text, 'queued'::text, 'discarded'::text])))
);

ALTER TABLE ONLY public.agent_routine_runs FORCE ROW LEVEL SECURITY;


CREATE TABLE public.agent_routines (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    agent_id text NOT NULL,
    session_id text,
    room_id text,
    workspace_id text NOT NULL,
    authorization_snapshot jsonb NOT NULL,
    membership_version integer NOT NULL,
    name text NOT NULL,
    description text NOT NULL,
    prompt text NOT NULL,
    trigger_type text NOT NULL,
    cron_expression text,
    event_pattern text,
    timezone text NOT NULL,
    enabled boolean NOT NULL,
    wake_on_trigger boolean NOT NULL,
    next_run_at timestamp with time zone,
    last_run_at timestamp with time zone,
    blocked_reason text,
    deleted_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT agent_routines_check CHECK (((session_id IS NULL) <> (room_id IS NULL))),
    CONSTRAINT agent_routines_check1 CHECK ((((trigger_type = 'cron'::text) = (cron_expression IS NOT NULL)) AND ((trigger_type = 'event'::text) = (event_pattern IS NOT NULL)))),
    CONSTRAINT agent_routines_description_check CHECK ((char_length(description) <= 1024)),
    CONSTRAINT agent_routines_name_check CHECK (((char_length(name) >= 1) AND (char_length(name) <= 120))),
    CONSTRAINT agent_routines_prompt_check CHECK (((octet_length(prompt) >= 1) AND (octet_length(prompt) <= 48000))),
    CONSTRAINT agent_routines_trigger_type_check CHECK ((trigger_type = ANY (ARRAY['cron'::text, 'event'::text]))),
    CONSTRAINT retired_agent_routine_disabled CHECK (((NOT enabled) AND (next_run_at IS NULL)))
);

ALTER TABLE ONLY public.agent_routines FORCE ROW LEVEL SECURITY;


CREATE TABLE public.agent_runtime_bindings (
    agent_id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    connection_id text,
    revision integer NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT agent_runtime_bindings_revision_check CHECK ((revision > 0))
);

ALTER TABLE ONLY public.agent_runtime_bindings FORCE ROW LEVEL SECURITY;


CREATE TABLE public.agents (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    workspace_id text NOT NULL,
    name text NOT NULL,
    harness_kind text NOT NULL,
    harness_config jsonb DEFAULT '{}'::jsonb NOT NULL,
    capabilities jsonb DEFAULT '[]'::jsonb NOT NULL,
    llm_model text,
    avatar_data_url text,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    workspace_visibility text DEFAULT 'personal'::text NOT NULL,
    followups_enabled boolean DEFAULT true NOT NULL,
    followups_version integer DEFAULT 1 NOT NULL,
    deleted_at timestamp with time zone,
    CONSTRAINT agents_capabilities_check CHECK ((jsonb_typeof(capabilities) = 'array'::text)),
    CONSTRAINT agents_followups_version_check CHECK ((followups_version > 0)),
    CONSTRAINT agents_harness_config_check CHECK ((jsonb_typeof(harness_config) = 'object'::text)),
    CONSTRAINT agents_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 80))),
    CONSTRAINT agents_version_check CHECK ((version > 0)),
    CONSTRAINT agents_workspace_visibility_check CHECK ((workspace_visibility = 'personal'::text))
);

ALTER TABLE ONLY public.agents FORCE ROW LEVEL SECURITY;


CREATE TABLE public.catalog_events (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    organization_id text NOT NULL,
    actor_user_id integer NOT NULL,
    item_id text NOT NULL,
    workspace_id text,
    agent_id text,
    action text NOT NULL,
    details jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT catalog_events_action_check CHECK ((action = ANY (ARRAY['published'::text, 'reviewed'::text, 'lifecycle'::text, 'installed'::text, 'uninstalled'::text, 'bound'::text, 'unbound'::text, 'attached'::text, 'detached'::text]))),
    CONSTRAINT catalog_events_details_check CHECK (((jsonb_typeof(details) = 'object'::text) AND (octet_length((details)::text) <= 32768)))
);

ALTER TABLE ONLY public.catalog_events FORCE ROW LEVEL SECURITY;


CREATE TABLE public.catalog_installs (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    item_id text NOT NULL,
    version_id text NOT NULL,
    review_revision integer NOT NULL,
    catalog_epoch integer NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    grant_id uuid DEFAULT gen_random_uuid() NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    installed_by_user_id integer NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT catalog_installs_catalog_epoch_check CHECK ((catalog_epoch > 0)),
    CONSTRAINT catalog_installs_review_revision_check CHECK ((review_revision > 0)),
    CONSTRAINT catalog_installs_revision_check CHECK ((revision > 0))
);

ALTER TABLE ONLY public.catalog_installs FORCE ROW LEVEL SECURITY;


CREATE TABLE public.catalog_items (
    id text NOT NULL,
    organization_id text NOT NULL,
    owner_user_id integer NOT NULL,
    scope text NOT NULL,
    workspace_id text,
    kind text NOT NULL,
    lifecycle_status text DEFAULT 'unlisted'::text NOT NULL,
    current_version_id text,
    grant_epoch integer DEFAULT 1 NOT NULL,
    revision integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    legacy_source jsonb,
    CONSTRAINT catalog_items_check CHECK (((scope = 'workspace'::text) = (workspace_id IS NOT NULL))),
    CONSTRAINT catalog_items_grant_epoch_check CHECK ((grant_epoch > 0)),
    CONSTRAINT catalog_items_id_check CHECK (((length(id) >= 1) AND (length(id) <= 200))),
    CONSTRAINT catalog_items_kind_check CHECK ((kind = ANY (ARRAY['skill'::text, 'mcp'::text, 'template'::text, 'workflow'::text]))),
    CONSTRAINT catalog_items_legacy_source_check CHECK (((legacy_source IS NULL) OR ((jsonb_typeof(legacy_source) = 'object'::text) AND (octet_length((legacy_source)::text) <= 1048576)))),
    CONSTRAINT catalog_items_lifecycle_status_check CHECK ((lifecycle_status = ANY (ARRAY['active'::text, 'unlisted'::text, 'suspended'::text, 'deleted'::text]))),
    CONSTRAINT catalog_items_revision_check CHECK ((revision > 0)),
    CONSTRAINT catalog_items_scope_check CHECK ((scope = ANY (ARRAY['organization'::text, 'workspace'::text, 'public'::text])))
);

ALTER TABLE ONLY public.catalog_items FORCE ROW LEVEL SECURITY;


CREATE TABLE public.catalog_versions (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    organization_id text NOT NULL,
    item_id text NOT NULL,
    kind text NOT NULL,
    version text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    dependencies jsonb DEFAULT '[]'::jsonb NOT NULL,
    capabilities jsonb DEFAULT '[]'::jsonb NOT NULL,
    metadata jsonb DEFAULT '{}'::jsonb NOT NULL,
    blob_ref text,
    sha256 text,
    size bigint DEFAULT 0 NOT NULL,
    published_by_user_id integer NOT NULL,
    review_status text DEFAULT 'pending'::text NOT NULL,
    review_revision integer DEFAULT 1 NOT NULL,
    reviewed_by_user_id integer,
    review_reason text DEFAULT ''::text NOT NULL,
    reviewed_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    legacy_source jsonb,
    CONSTRAINT catalog_versions_capabilities_check CHECK (((jsonb_typeof(capabilities) = 'array'::text) AND (jsonb_array_length(capabilities) <= 128) AND (octet_length((capabilities)::text) <= 32768))),
    CONSTRAINT catalog_versions_check CHECK ((((blob_ref IS NULL) AND (sha256 IS NULL) AND (size = 0) AND (kind <> 'skill'::text)) OR ((length(blob_ref) BETWEEN 1 AND 500) AND (sha256 ~ '^[a-f0-9]{64}$'::text) AND (size > 0)))),
    CONSTRAINT catalog_versions_check1 CHECK ((((review_status = 'pending'::text) AND (reviewed_by_user_id IS NULL) AND (reviewed_at IS NULL)) OR ((review_status <> 'pending'::text) AND (reviewed_by_user_id IS NOT NULL) AND (reviewed_at IS NOT NULL)))),
    CONSTRAINT catalog_versions_check2 CHECK (((review_status <> ALL (ARRAY['rejected'::text, 'revoked'::text])) OR (length(btrim(review_reason)) > 0))),
    CONSTRAINT catalog_versions_dependencies_check CHECK (((jsonb_typeof(dependencies) = 'array'::text) AND (jsonb_array_length(dependencies) <= 32) AND (octet_length((dependencies)::text) <= 16384))),
    CONSTRAINT catalog_versions_description_check CHECK ((length(description) <= 8000)),
    CONSTRAINT catalog_versions_legacy_source_check CHECK (((legacy_source IS NULL) OR ((jsonb_typeof(legacy_source) = 'object'::text) AND (octet_length((legacy_source)::text) <= 1048576)))),
    CONSTRAINT catalog_versions_metadata_check CHECK (((jsonb_typeof(metadata) = 'object'::text) AND (octet_length((metadata)::text) <= 262144))),
    CONSTRAINT catalog_versions_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 200))),
    CONSTRAINT catalog_versions_review_reason_check CHECK ((length(review_reason) <= 1000)),
    CONSTRAINT catalog_versions_review_revision_check CHECK ((review_revision > 0)),
    CONSTRAINT catalog_versions_review_status_check CHECK ((review_status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'revoked'::text]))),
    CONSTRAINT catalog_versions_size_check CHECK (((size >= 0) AND (size <= 52428800))),
    CONSTRAINT catalog_versions_version_check CHECK (((length(btrim(version)) >= 1) AND (length(btrim(version)) <= 128)))
);

ALTER TABLE ONLY public.catalog_versions FORCE ROW LEVEL SECURITY;


CREATE TABLE public.device_file_payloads (
    request_id text NOT NULL,
    side text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    sha256 text NOT NULL,
    size integer NOT NULL,
    ref text NOT NULL,
    ready boolean DEFAULT false NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    sweep_after timestamp with time zone NOT NULL,
    cleanup_token uuid,
    cleaned_at timestamp with time zone,
    CONSTRAINT device_file_payloads_check CHECK ((ref = (((((('device-transfer/'::text || request_id) || '/'::text) || side) || '/'::text) || "left"(sha256, 24)) || '.bin'::text))),
    CONSTRAINT device_file_payloads_sha256_check CHECK ((sha256 ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT device_file_payloads_side_check CHECK ((side = ANY (ARRAY['input'::text, 'result'::text]))),
    CONSTRAINT device_file_payloads_size_check CHECK (((size >= 1) AND (size <= 29360128)))
);

ALTER TABLE ONLY public.device_file_payloads FORCE ROW LEVEL SECURITY;


CREATE TABLE public.device_file_requests (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    request_id uuid NOT NULL,
    node_id text NOT NULL,
    node_epoch uuid NOT NULL,
    workspace_grant_id text NOT NULL,
    grant_version integer NOT NULL,
    grant_token uuid NOT NULL,
    agent_id text NOT NULL,
    workspace_ref text NOT NULL,
    public_user_id text NOT NULL,
    operation text NOT NULL,
    path text NOT NULL,
    input_digest text,
    state text DEFAULT 'queued'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    claimed_at timestamp with time zone,
    ended_at timestamp with time zone,
    result_digest text,
    requires_payload boolean DEFAULT false NOT NULL,
    CONSTRAINT device_file_requests_check CHECK (((operation = ANY (ARRAY['upload'::text, 'edit'::text])) = (input_digest IS NOT NULL))),
    CONSTRAINT device_file_requests_check1 CHECK (((state = 'completed'::text) = (result_digest IS NOT NULL))),
    CONSTRAINT device_file_requests_check2 CHECK (((state = ANY (ARRAY['completed'::text, 'cancelled'::text, 'unknown'::text])) = (ended_at IS NOT NULL))),
    CONSTRAINT device_file_requests_check3 CHECK (((state <> ALL (ARRAY['claimed'::text, 'completed'::text, 'unknown'::text])) OR (claimed_at IS NOT NULL))),
    CONSTRAINT device_file_requests_input_digest_check CHECK (((input_digest IS NULL) OR (input_digest ~ '^[a-f0-9]{64}$'::text))),
    CONSTRAINT device_file_requests_operation_check CHECK ((operation = ANY (ARRAY['directory'::text, 'read'::text, 'download'::text, 'upload'::text, 'edit'::text]))),
    CONSTRAINT device_file_requests_path_check CHECK ((length(path) <= 2048)),
    CONSTRAINT device_file_requests_result_digest_check CHECK (((result_digest IS NULL) OR (result_digest ~ '^[a-f0-9]{64}$'::text))),
    CONSTRAINT device_file_requests_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'claimed'::text, 'completed'::text, 'cancelled'::text, 'unknown'::text])))
);

ALTER TABLE ONLY public.device_file_requests FORCE ROW LEVEL SECURITY;


CREATE TABLE public.device_workspace_grants (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    agent_id text NOT NULL,
    node_id text NOT NULL,
    node_epoch uuid NOT NULL,
    workspace_ref text NOT NULL,
    workspace_name text NOT NULL,
    read_only boolean NOT NULL,
    project_memory boolean NOT NULL,
    file_access boolean NOT NULL,
    enabled boolean NOT NULL,
    version integer NOT NULL,
    grant_id uuid NOT NULL,
    CONSTRAINT device_workspace_grants_version_check CHECK ((version > 0)),
    CONSTRAINT device_workspace_grants_workspace_name_check CHECK (((length(workspace_name) >= 1) AND (length(workspace_name) <= 160))),
    CONSTRAINT device_workspace_grants_workspace_ref_check CHECK (((length(workspace_ref) >= 1) AND (length(workspace_ref) <= 160)))
);

ALTER TABLE ONLY public.device_workspace_grants FORCE ROW LEVEL SECURITY;


CREATE TABLE public.notification_inbox (
    id bigint CONSTRAINT direct_inbox_id_not_null NOT NULL,
    organization_id text CONSTRAINT direct_inbox_organization_id_not_null NOT NULL,
    thread_id text,
    message_id text,
    user_id integer CONSTRAINT direct_inbox_user_id_not_null NOT NULL,
    dismissed_at timestamp with time zone,
    room_id text,
    room_message_id text,
    task_node_id text,
    task_kind text,
    task_body text,
    read_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    discussion_message_id text,
    change_set_id text,
    change_set_kind text,
    change_set_body text,
    CONSTRAINT notification_inbox_change_set_body_check CHECK ((length(change_set_body) <= 500)),
    CONSTRAINT notification_inbox_change_set_kind_check CHECK ((change_set_kind = ANY (ARRAY['change_set_pending'::text, 'change_set_merged'::text, 'change_set_rejected'::text, 'change_set_rolled_back'::text]))),
    CONSTRAINT notification_inbox_task_kind_check CHECK ((task_kind = ANY (ARRAY['task_assigned'::text, 'task_rework'::text, 'task_review'::text]))),
    CONSTRAINT notification_target CHECK ((((change_set_id IS NULL) AND (change_set_kind IS NULL) AND (change_set_body IS NULL) AND (((task_node_id IS NULL) AND (task_kind IS NULL) AND (task_body IS NULL) AND (read_at IS NULL) AND (((thread_id IS NOT NULL) AND (message_id IS NOT NULL) AND (room_id IS NULL) AND (room_message_id IS NULL) AND (discussion_message_id IS NULL)) OR ((thread_id IS NULL) AND (message_id IS NULL) AND (room_id IS NOT NULL) AND (num_nonnulls(room_message_id, discussion_message_id) = 1)))) OR ((task_node_id IS NOT NULL) AND (task_kind IS NOT NULL) AND (task_body IS NOT NULL) AND (room_id IS NOT NULL) AND (thread_id IS NULL) AND (message_id IS NULL) AND (room_message_id IS NULL) AND (discussion_message_id IS NULL)))) OR ((change_set_id IS NOT NULL) AND (change_set_kind IS NOT NULL) AND (change_set_body IS NOT NULL) AND (room_id IS NOT NULL) AND (num_nonnulls(thread_id, message_id, room_message_id, discussion_message_id, task_node_id, task_kind, task_body) = 0))))
);

ALTER TABLE ONLY public.notification_inbox FORCE ROW LEVEL SECURITY;


ALTER TABLE public.notification_inbox ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.direct_inbox_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


CREATE TABLE public.direct_messages (
    id text NOT NULL,
    organization_id text NOT NULL,
    thread_id text NOT NULL,
    sequence integer NOT NULL,
    sender_user_id integer NOT NULL,
    request_id text NOT NULL,
    body text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    attachments jsonb DEFAULT '[]'::jsonb NOT NULL,
    CONSTRAINT direct_messages_attachments_check CHECK (((jsonb_typeof(attachments) = 'array'::text) AND (jsonb_array_length(attachments) <= 10))),
    CONSTRAINT direct_messages_check CHECK (((length(btrim(body)) <= 20000) AND ((length(btrim(body)) > 0) OR (jsonb_array_length(attachments) > 0)))),
    CONSTRAINT direct_messages_sequence_check CHECK ((sequence > 0))
);

ALTER TABLE ONLY public.direct_messages FORCE ROW LEVEL SECURITY;


CREATE TABLE public.direct_read_cursors (
    organization_id text NOT NULL,
    thread_id text NOT NULL,
    user_id integer NOT NULL,
    last_sequence integer NOT NULL,
    CONSTRAINT direct_read_cursors_last_sequence_check CHECK ((last_sequence >= 0))
);

ALTER TABLE ONLY public.direct_read_cursors FORCE ROW LEVEL SECURITY;


CREATE TABLE public.direct_threads (
    id text NOT NULL,
    organization_id text NOT NULL,
    low_user_id integer NOT NULL,
    high_user_id integer NOT NULL,
    last_sequence integer DEFAULT 0 NOT NULL,
    CONSTRAINT direct_threads_check CHECK ((low_user_id < high_user_id)),
    CONSTRAINT direct_threads_last_sequence_check CHECK ((last_sequence >= 0))
);

ALTER TABLE ONLY public.direct_threads FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_approvals (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    workspace_id text NOT NULL,
    agent_id text NOT NULL,
    agent_name text NOT NULL,
    agent_version integer NOT NULL,
    room_id text,
    session_id text NOT NULL,
    action_digest text NOT NULL,
    tool_name text NOT NULL,
    tool_input jsonb NOT NULL,
    severity text NOT NULL,
    summary text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    timeout_ms integer NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    decided_at timestamp with time zone,
    decided_by integer,
    decision_reason text,
    CONSTRAINT execution_approvals_action_digest_check CHECK ((action_digest ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_approvals_agent_version_check CHECK ((agent_version > 0)),
    CONSTRAINT execution_approvals_check CHECK (((expires_at > created_at) AND (expires_at <= (created_at + ((timeout_ms)::double precision * '00:00:00.001'::interval))))),
    CONSTRAINT execution_approvals_check1 CHECK (((status = 'pending'::text) = (decided_at IS NULL))),
    CONSTRAINT execution_approvals_check2 CHECK (((decided_by IS NULL) OR (status = ANY (ARRAY['approved'::text, 'rejected'::text])))),
    CONSTRAINT execution_approvals_decision_reason_check CHECK ((octet_length(decision_reason) <= 2048)),
    CONSTRAINT execution_approvals_severity_check CHECK ((severity = ANY (ARRAY['low'::text, 'medium'::text, 'high'::text]))),
    CONSTRAINT execution_approvals_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'approved'::text, 'rejected'::text, 'cancelled'::text, 'timed_out'::text]))),
    CONSTRAINT execution_approvals_summary_check CHECK ((octet_length(summary) <= 4096)),
    CONSTRAINT execution_approvals_timeout_ms_check CHECK (((timeout_ms >= 1) AND (timeout_ms <= 1800000))),
    CONSTRAINT execution_approvals_tool_input_check CHECK (((jsonb_typeof(tool_input) = 'object'::text) AND (octet_length((tool_input)::text) <= 131072))),
    CONSTRAINT execution_approvals_tool_name_check CHECK (((octet_length(tool_name) >= 1) AND (octet_length(tool_name) <= 200)))
);

ALTER TABLE ONLY public.execution_approvals FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_attempts (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    state text NOT NULL,
    lease_token_hash text NOT NULL,
    claimed_at timestamp with time zone DEFAULT now() NOT NULL,
    started_at timestamp with time zone,
    ended_at timestamp with time zone,
    failure_code text,
    device_catalog jsonb,
    CONSTRAINT execution_attempts_attempt_check CHECK ((attempt > 0)),
    CONSTRAINT execution_attempts_check CHECK (((state = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text, 'interrupted'::text])) = (ended_at IS NOT NULL))),
    CONSTRAINT execution_attempts_device_catalog_check CHECK (((device_catalog IS NULL) OR ((jsonb_typeof(device_catalog) = 'object'::text) AND (jsonb_typeof((device_catalog -> 'skills'::text)) = 'array'::text) AND (jsonb_typeof((device_catalog -> 'mcps'::text)) = 'array'::text)))),
    CONSTRAINT execution_attempts_lease_token_hash_check CHECK ((lease_token_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_attempts_state_check CHECK ((state = ANY (ARRAY['leased'::text, 'running'::text, 'completed'::text, 'failed'::text, 'cancelled'::text, 'interrupted'::text])))
);

ALTER TABLE ONLY public.execution_attempts FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_devices (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    device_id text NOT NULL,
    epoch uuid NOT NULL,
    token_hash text NOT NULL,
    name text NOT NULL,
    capabilities jsonb NOT NULL,
    membership_version integer NOT NULL,
    user_token_version integer NOT NULL,
    heartbeat_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    revoked_at timestamp with time zone,
    cloud_tool_heartbeat_at timestamp with time zone,
    CONSTRAINT execution_devices_capabilities_check CHECK (((jsonb_typeof(capabilities) = 'object'::text) AND (octet_length((capabilities)::text) <= 8192))),
    CONSTRAINT execution_devices_name_check CHECK (((length(name) >= 1) AND (length(name) <= 80))),
    CONSTRAINT execution_devices_token_hash_check CHECK ((token_hash ~ '^[a-f0-9]{64}$'::text))
);

ALTER TABLE ONLY public.execution_devices FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_dispatch (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    kind text NOT NULL,
    consent_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    request_message_id text,
    CONSTRAINT execution_dispatch_check CHECK (((kind = 'room-cloud'::text) = (request_message_id IS NOT NULL))),
    CONSTRAINT execution_dispatch_kind_check CHECK ((kind = ANY (ARRAY['private-cloud'::text, 'room-cloud'::text, 'private-device'::text])))
);

ALTER TABLE ONLY public.execution_dispatch FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_environment_bindings (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    purpose text NOT NULL,
    environment_id text NOT NULL,
    policy_digest text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

ALTER TABLE ONLY public.execution_environment_bindings FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_environments (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    workspace_id text NOT NULL,
    agent_id text NOT NULL,
    session_id text NOT NULL,
    room_id text,
    purpose text NOT NULL,
    provider_kind text NOT NULL,
    provider_key text NOT NULL,
    worker_id text NOT NULL,
    owner_token_hash text NOT NULL,
    creation_token_hash text NOT NULL,
    owner_expires_at timestamp with time zone DEFAULT (clock_timestamp() + '00:01:00'::interval) NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    policy_digest text NOT NULL,
    boundary_hash text NOT NULL,
    image_digest text NOT NULL,
    backend_ref text,
    launch_attempted boolean DEFAULT false NOT NULL,
    creation_confirmed boolean DEFAULT false NOT NULL,
    state text DEFAULT 'reserved'::text NOT NULL,
    failure_code text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    destroyed_at timestamp with time zone,
    hard_expires_at timestamp with time zone DEFAULT (clock_timestamp() + '24:00:00'::interval) NOT NULL,
    CONSTRAINT execution_environments_backend_ref_check CHECK (((octet_length(backend_ref) >= 1) AND (octet_length(backend_ref) <= 2048))),
    CONSTRAINT execution_environments_boundary_hash_check CHECK ((boundary_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_environments_check CHECK (((state = 'destroyed'::text) = (destroyed_at IS NOT NULL))),
    CONSTRAINT execution_environments_check1 CHECK (((NOT creation_confirmed) OR (backend_ref IS NOT NULL))),
    CONSTRAINT execution_environments_check2 CHECK ((hard_expires_at > created_at)),
    CONSTRAINT execution_environments_creation_token_hash_check CHECK ((creation_token_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_environments_failure_code_check CHECK ((failure_code ~ '^[a-z][a-z0-9_]{0,79}$'::text)),
    CONSTRAINT execution_environments_image_digest_check CHECK ((image_digest ~ '@sha256:[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_environments_owner_token_hash_check CHECK ((owner_token_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_environments_policy_digest_check CHECK ((policy_digest ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_environments_purpose_check CHECK ((purpose = ANY (ARRAY['runtime'::text, 'tools'::text]))),
    CONSTRAINT execution_environments_state_check CHECK ((state = ANY (ARRAY['reserved'::text, 'starting'::text, 'running'::text, 'awaiting_approval'::text, 'idle'::text, 'stopping'::text, 'orphaned'::text, 'destroyed'::text])))
);

ALTER TABLE ONLY public.execution_environments FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_grants (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    payload jsonb NOT NULL,
    payload_digest text NOT NULL,
    signature text NOT NULL,
    agent_owner_user_id integer NOT NULL,
    agent_version integer NOT NULL,
    binding_id uuid NOT NULL,
    binding_version integer NOT NULL,
    provider_id text NOT NULL,
    provider_organization_id text NOT NULL,
    provider_version integer NOT NULL,
    model text NOT NULL,
    status text DEFAULT 'issued'::text NOT NULL,
    issued_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    previous_payload_digest text,
    previous_expires_at timestamp with time zone,
    CONSTRAINT execution_grants_agent_version_check CHECK ((agent_version > 0)),
    CONSTRAINT execution_grants_binding_version_check CHECK ((binding_version > 0)),
    CONSTRAINT execution_grants_check CHECK ((expires_at > issued_at)),
    CONSTRAINT execution_grants_check1 CHECK ((((payload ->> 'organizationId'::text) = organization_id) AND ((payload ->> 'runId'::text) = job_id) AND (((payload ->> 'attempt'::text))::integer = attempt))),
    CONSTRAINT execution_grants_payload_check CHECK ((jsonb_typeof(payload) = 'object'::text)),
    CONSTRAINT execution_grants_payload_digest_check CHECK ((payload_digest ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_grants_previous_payload_digest_check CHECK (((previous_payload_digest IS NULL) OR (previous_payload_digest ~ '^[a-f0-9]{64}$'::text))),
    CONSTRAINT execution_grants_provider_version_check CHECK ((provider_version > 0)),
    CONSTRAINT execution_grants_status_check CHECK ((status = ANY (ARRAY['issued'::text, 'revoked'::text])))
);

ALTER TABLE ONLY public.execution_grants FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_jobs (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    membership_version integer NOT NULL,
    request_id text NOT NULL,
    payload_hash text NOT NULL,
    session_id text,
    room_id text,
    agent_id text NOT NULL,
    agent_owner_user_id integer NOT NULL,
    workspace_id text NOT NULL,
    authorization_snapshot jsonb NOT NULL,
    concurrency_key text NOT NULL,
    prompt text NOT NULL,
    state text DEFAULT 'queued'::text NOT NULL,
    attempt integer DEFAULT 0 NOT NULL,
    max_attempts integer NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    available_at timestamp with time zone DEFAULT now() NOT NULL,
    lease_owner text,
    lease_token_hash text,
    lease_expires_at timestamp with time zone,
    failure_code text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone,
    result_hash text,
    published_run_id text,
    published_room_message_id text,
    publication_suppressed boolean DEFAULT false NOT NULL,
    delivery_files jsonb DEFAULT '[]'::jsonb NOT NULL,
    policy_deadline_at timestamp with time zone,
    purpose text DEFAULT 'conversation'::text NOT NULL,
    retry_of text,
    dead_letter_reason text,
    compaction_summary text,
    subagent_activity jsonb DEFAULT '[]'::jsonb NOT NULL,
    work_delegation_id text,
    environment_policy jsonb,
    failure_message text,
    CONSTRAINT execution_concurrency_target CHECK (
CASE
    WHEN (authorization_snapshot ? 'deviceNodeId'::text) THEN ((session_id IS NOT NULL) AND ((authorization_snapshot ->> 'deviceNodeId'::text) IS NOT NULL) AND ((authorization_snapshot ->> 'deviceWorkspaceRef'::text) IS NOT NULL) AND (concurrency_key = ((('device:'::text || (authorization_snapshot ->> 'deviceNodeId'::text)) || ':'::text) || (authorization_snapshot ->> 'deviceWorkspaceRef'::text))))
    ELSE (concurrency_key =
    CASE
        WHEN (session_id IS NOT NULL) THEN ('private:'::text || session_id)
        ELSE ((('room:'::text || room_id) || ':'::text) || agent_id)
    END)
END),
    CONSTRAINT execution_jobs_attempt_check CHECK ((attempt >= 0)),
    CONSTRAINT execution_jobs_authorization_snapshot_check CHECK ((jsonb_typeof(authorization_snapshot) = 'object'::text)),
    CONSTRAINT execution_jobs_check CHECK ((((session_id IS NOT NULL) AND (room_id IS NULL) AND (user_id = agent_owner_user_id)) OR ((session_id IS NULL) AND (room_id IS NOT NULL)))),
    CONSTRAINT execution_jobs_check2 CHECK ((attempt <= max_attempts)),
    CONSTRAINT execution_jobs_check3 CHECK (((state = ANY (ARRAY['leased'::text, 'running'::text, 'cancel_requested'::text])) = ((lease_owner IS NOT NULL) AND (lease_token_hash IS NOT NULL) AND (lease_expires_at IS NOT NULL)))),
    CONSTRAINT execution_jobs_check4 CHECK (((state = ANY (ARRAY['leased'::text, 'running'::text, 'cancel_requested'::text])) OR ((lease_owner IS NULL) AND (lease_token_hash IS NULL) AND (lease_expires_at IS NULL)))),
    CONSTRAINT execution_jobs_check5 CHECK (((state = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text, 'interrupted'::text])) = (ended_at IS NOT NULL))),
    CONSTRAINT execution_jobs_check6 CHECK (((delivery_files = '[]'::jsonb) OR ((state = 'completed'::text) AND (result_hash IS NOT NULL) AND (published_room_message_id IS NOT NULL)))),
    CONSTRAINT execution_jobs_compaction_summary_check CHECK (((octet_length(compaction_summary) >= 1) AND (octet_length(compaction_summary) <= 32768))),
    CONSTRAINT execution_jobs_lease_token_hash_check CHECK (((lease_token_hash IS NULL) OR (lease_token_hash ~ '^[a-f0-9]{64}$'::text))),
    CONSTRAINT execution_jobs_max_attempts_check CHECK (((max_attempts >= 1) AND (max_attempts <= 10))),
    CONSTRAINT execution_jobs_membership_version_check CHECK ((membership_version > 0)),
    CONSTRAINT execution_jobs_payload_hash_check CHECK ((payload_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_jobs_prompt_check CHECK (((octet_length(prompt) >= 1) AND (octet_length(prompt) <= 65536))),
    CONSTRAINT execution_jobs_purpose_check CHECK ((purpose = ANY (ARRAY['conversation'::text, 'compact'::text]))),
    CONSTRAINT execution_jobs_request_id_check CHECK (((octet_length(request_id) >= 1) AND (octet_length(request_id) <= 200))),
    CONSTRAINT execution_jobs_result_hash_check CHECK (((result_hash IS NULL) OR (result_hash ~ '^[a-f0-9]{64}$'::text))),
    CONSTRAINT execution_jobs_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'leased'::text, 'running'::text, 'retry_wait'::text, 'cancel_requested'::text, 'completed'::text, 'failed'::text, 'cancelled'::text, 'interrupted'::text]))),
    CONSTRAINT execution_jobs_subagent_activity_check CHECK (((jsonb_typeof(subagent_activity) = 'array'::text) AND (jsonb_array_length(subagent_activity) <= 64))),
    CONSTRAINT execution_jobs_version_check CHECK ((version > 0)),
    CONSTRAINT execution_output_terminal CHECK ((((result_hash IS NULL) AND (published_run_id IS NULL) AND (published_room_message_id IS NULL) AND (NOT publication_suppressed)) OR ((result_hash IS NOT NULL) AND (state = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text])) AND (((purpose = 'compact'::text) AND (session_id IS NOT NULL) AND (published_run_id IS NULL) AND (published_room_message_id IS NULL) AND (NOT publication_suppressed) AND ((state <> 'completed'::text) OR (compaction_summary IS NOT NULL))) OR ((purpose = 'conversation'::text) AND ((publication_suppressed AND (published_run_id IS NULL) AND (published_room_message_id IS NULL)) OR ((NOT publication_suppressed) AND (((session_id IS NOT NULL) AND (published_run_id IS NOT NULL) AND (published_room_message_id IS NULL)) OR ((room_id IS NOT NULL) AND (published_room_message_id IS NOT NULL) AND (published_run_id IS NULL))))))))))
);

ALTER TABLE ONLY public.execution_jobs FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_model_requests (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    seq integer NOT NULL,
    http_status integer NOT NULL,
    error_code text,
    error_message text,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT execution_model_requests_error_code_check CHECK (((error_code IS NULL) OR (error_code ~ '^[a-z][a-z0-9_]{0,79}$'::text))),
    CONSTRAINT execution_model_requests_error_message_check CHECK (((error_message IS NULL) OR (length(error_message) <= 600))),
    CONSTRAINT execution_model_requests_http_status_check CHECK (((http_status >= 100) AND (http_status <= 599))),
    CONSTRAINT execution_model_requests_seq_check CHECK (((seq > 0) AND (seq <= 10000)))
);

ALTER TABLE ONLY public.execution_model_requests FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_policies (
    organization_id text NOT NULL,
    workspace_id text,
    workspace_key text GENERATED ALWAYS AS (COALESCE(workspace_id, ''::text)) STORED NOT NULL,
    allowed_capabilities text[] DEFAULT '{}'::text[] NOT NULL,
    allowed_harnesses text[] DEFAULT '{}'::text[] NOT NULL,
    max_concurrent_runs integer DEFAULT 0 NOT NULL,
    max_run_seconds integer DEFAULT 86400 NOT NULL,
    max_run_starts_per_minute integer DEFAULT 0 NOT NULL,
    updated_by text NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT execution_policies_max_concurrent_runs_check CHECK (((max_concurrent_runs >= 0) AND (max_concurrent_runs <= 10000))),
    CONSTRAINT execution_policies_max_run_seconds_check CHECK (((max_run_seconds >= 0) AND (max_run_seconds <= 86400))),
    CONSTRAINT execution_policies_max_run_starts_per_minute_check CHECK (((max_run_starts_per_minute >= 0) AND (max_run_starts_per_minute <= 100000)))
);

ALTER TABLE ONLY public.execution_policies FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_progress (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    revision integer NOT NULL,
    snapshot jsonb NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT execution_progress_revision_check CHECK ((revision > 0)),
    CONSTRAINT execution_progress_snapshot_check CHECK (((jsonb_typeof(snapshot) = 'object'::text) AND (octet_length((snapshot)::text) <= 524288)))
);

ALTER TABLE ONLY public.execution_progress FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_review_acknowledgements (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    acknowledged_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

ALTER TABLE ONLY public.execution_review_acknowledgements FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_schedule_calls (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    call_id text NOT NULL,
    payload_hash text NOT NULL,
    result jsonb NOT NULL,
    CONSTRAINT execution_schedule_calls_call_id_check CHECK (((octet_length(call_id) >= 1) AND (octet_length(call_id) <= 256)))
);

ALTER TABLE ONLY public.execution_schedule_calls FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_schedule_checks (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    notify boolean NOT NULL,
    summary text NOT NULL,
    message text,
    outcome text,
    CONSTRAINT execution_schedule_checks_check CHECK (((NOT notify) OR ((message IS NOT NULL) AND ((length(btrim(message)) >= 1) AND (length(btrim(message)) <= 16000))))),
    CONSTRAINT execution_schedule_checks_outcome_check CHECK ((outcome = ANY (ARRAY['completed'::text, 'attention'::text]))),
    CONSTRAINT execution_schedule_checks_summary_check CHECK (((length(btrim(summary)) >= 1) AND (length(btrim(summary)) <= 2000))),
    CONSTRAINT followup_attention_notice CHECK (((outcome IS DISTINCT FROM 'attention'::text) OR notify))
);

ALTER TABLE ONLY public.execution_schedule_checks FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_schedule_runs (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    schedule_id text NOT NULL,
    scheduled_at timestamp with time zone NOT NULL,
    queued_at timestamp with time zone DEFAULT now() NOT NULL,
    job_id text,
    status text NOT NULL,
    reason text,
    notification text NOT NULL,
    CONSTRAINT execution_schedule_runs_notification_check CHECK ((notification = ANY (ARRAY['always'::text, 'changes'::text]))),
    CONSTRAINT execution_schedule_runs_status_check CHECK ((status = ANY (ARRAY['queued'::text, 'skipped'::text, 'blocked'::text])))
);

ALTER TABLE ONLY public.execution_schedule_runs FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_schedules (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    agent_id text NOT NULL,
    agent_owner_user_id integer NOT NULL,
    workspace_id text NOT NULL,
    session_id text,
    room_id text,
    source_message_id text,
    source_job_id text,
    membership_version integer NOT NULL,
    authorization_snapshot jsonb NOT NULL,
    consent_id text NOT NULL,
    name text NOT NULL,
    instructions text NOT NULL,
    reason text NOT NULL,
    cron text NOT NULL,
    timezone text NOT NULL,
    ends_at timestamp with time zone,
    notification text NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    cancelled_at timestamp with time zone,
    next_run_at timestamp with time zone,
    last_run_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    blocked_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    kind text DEFAULT 'recurring'::text NOT NULL,
    due_at timestamp with time zone,
    followups_version integer,
    workflow_id text,
    CONSTRAINT bounded_followup CHECK ((((kind = 'recurring'::text) AND (due_at IS NULL) AND (followups_version IS NULL)) OR ((kind = 'followup'::text) AND (due_at IS NOT NULL) AND (ends_at IS NOT NULL) AND (source_job_id IS NOT NULL) AND (followups_version IS NOT NULL) AND (followups_version > 0) AND (due_at <= ends_at) AND (ends_at <= (created_at + '720:00:00'::interval)) AND (notification = 'changes'::text) AND (cron = '@once'::text) AND (timezone = 'UTC'::text)))),
    CONSTRAINT execution_schedules_check CHECK ((((session_id IS NOT NULL) AND (room_id IS NULL) AND (source_message_id IS NULL)) OR ((room_id IS NOT NULL) AND (session_id IS NULL) AND (source_message_id IS NOT NULL)))),
    CONSTRAINT execution_schedules_check1 CHECK ((enabled OR (next_run_at IS NULL))),
    CONSTRAINT execution_schedules_check2 CHECK (((cancelled_at IS NULL) OR (NOT enabled))),
    CONSTRAINT execution_schedules_check3 CHECK (((workflow_id IS NULL) OR (kind = 'followup'::text))),
    CONSTRAINT execution_schedules_instructions_check CHECK (((length(btrim(instructions)) >= 1) AND (length(btrim(instructions)) <= 8000))),
    CONSTRAINT execution_schedules_kind_check CHECK ((kind = ANY (ARRAY['recurring'::text, 'followup'::text]))),
    CONSTRAINT execution_schedules_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 160))),
    CONSTRAINT execution_schedules_notification_check CHECK ((notification = ANY (ARRAY['always'::text, 'changes'::text])))
);

ALTER TABLE ONLY public.execution_schedules FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_steering (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    request_id text NOT NULL,
    ordinal integer NOT NULL,
    message text NOT NULL,
    state text DEFAULT 'queued'::text NOT NULL,
    output_position integer,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT execution_steering_message_check CHECK (((octet_length(message) >= 1) AND (octet_length(message) <= 8192))),
    CONSTRAINT execution_steering_output_position_check CHECK (((output_position >= 0) AND (output_position <= 2000))),
    CONSTRAINT execution_steering_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'dispatching'::text, 'delivered'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.execution_steering FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_tool_calls (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    id text NOT NULL,
    grant_digest text NOT NULL,
    call_digest text NOT NULL,
    call jsonb NOT NULL,
    receipt_hash text NOT NULL,
    modifies boolean NOT NULL,
    state text DEFAULT 'queued'::text NOT NULL,
    result jsonb,
    provider_result jsonb,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    dispatched_at timestamp with time zone,
    finished_at timestamp with time zone,
    deadline_at timestamp with time zone NOT NULL,
    device_result jsonb,
    CONSTRAINT execution_tool_calls_call_check CHECK ((jsonb_typeof(call) = 'object'::text)),
    CONSTRAINT execution_tool_calls_call_check1 CHECK ((octet_length((call)::text) <= 2200000)),
    CONSTRAINT execution_tool_calls_call_digest_check CHECK ((call_digest ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_tool_calls_check CHECK (((state = 'done'::text) = (result IS NOT NULL))),
    CONSTRAINT execution_tool_calls_check1 CHECK (((state = 'done'::text) = (finished_at IS NOT NULL))),
    CONSTRAINT execution_tool_calls_device_result_check CHECK (((device_result IS NULL) OR ((jsonb_typeof(device_result) = 'object'::text) AND (octet_length((device_result)::text) <= 6500000)))),
    CONSTRAINT execution_tool_calls_id_check CHECK (((octet_length(id) >= 1) AND (octet_length(id) <= 512))),
    CONSTRAINT execution_tool_calls_provider_result_check CHECK (((provider_result IS NULL) OR (jsonb_typeof(provider_result) = 'object'::text))),
    CONSTRAINT execution_tool_calls_receipt_hash_check CHECK ((receipt_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_tool_calls_result_check CHECK (((result IS NULL) OR (jsonb_typeof(result) = 'object'::text))),
    CONSTRAINT execution_tool_calls_result_check1 CHECK (((result IS NULL) OR (octet_length((result)::text) <= 6500000))),
    CONSTRAINT execution_tool_calls_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'dispatched'::text, 'done'::text])))
);

ALTER TABLE ONLY public.execution_tool_calls FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_tool_grants (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    payload jsonb NOT NULL,
    payload_digest text NOT NULL,
    signature text NOT NULL,
    agent_owner_user_id integer NOT NULL,
    agent_version integer NOT NULL,
    status text DEFAULT 'issued'::text NOT NULL,
    issued_at timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    previous_payload_digest text,
    previous_expires_at timestamp with time zone,
    CONSTRAINT execution_tool_grants_agent_version_check CHECK ((agent_version > 0)),
    CONSTRAINT execution_tool_grants_check CHECK ((expires_at > issued_at)),
    CONSTRAINT execution_tool_grants_check1 CHECK ((((payload ->> 'organizationId'::text) = organization_id) AND ((payload ->> 'runId'::text) = job_id) AND (((payload ->> 'attempt'::text))::integer = attempt) AND ((payload ->> 'harness'::text) = 'tools-only'::text) AND (jsonb_typeof((payload -> 'toolExecution'::text)) = 'object'::text))),
    CONSTRAINT execution_tool_grants_payload_check CHECK ((jsonb_typeof(payload) = 'object'::text)),
    CONSTRAINT execution_tool_grants_payload_digest_check CHECK ((payload_digest ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT execution_tool_grants_previous_payload_digest_check CHECK (((previous_payload_digest IS NULL) OR (previous_payload_digest ~ '^[a-f0-9]{64}$'::text))),
    CONSTRAINT execution_tool_grants_status_check CHECK ((status = ANY (ARRAY['issued'::text, 'revoked'::text, 'review'::text])))
);

ALTER TABLE ONLY public.execution_tool_grants FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_working_copies (
    job_id text NOT NULL,
    attempt integer NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    workspace_id text NOT NULL,
    workflow_id text NOT NULL,
    node_id text NOT NULL,
    status text DEFAULT 'preparing'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT execution_working_copies_status_check CHECK ((status = ANY (ARRAY['preparing'::text, 'ready'::text])))
);

ALTER TABLE ONLY public.execution_working_copies FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_working_copy_files (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    ordinal integer NOT NULL,
    path text NOT NULL,
    base_ref text,
    base_sha256 text,
    base_size integer,
    CONSTRAINT execution_working_copy_files_check CHECK ((((base_ref IS NULL) AND (base_sha256 IS NULL) AND (base_size IS NULL)) OR ((base_ref IS NOT NULL) AND (base_sha256 IS NOT NULL) AND (base_size IS NOT NULL) AND (base_ref ~ '^work-changeset/[a-f0-9]{24,64}[.]bin$'::text) AND (base_sha256 ~ '^[a-f0-9]{64}$'::text) AND ((base_size >= 0) AND (base_size <= 20971520))))),
    CONSTRAINT execution_working_copy_files_ordinal_check CHECK (((ordinal >= 0) AND (ordinal <= 99))),
    CONSTRAINT execution_working_copy_files_path_check CHECK (((length(path) >= 1) AND (length(path) <= 512)))
);

ALTER TABLE ONLY public.execution_working_copy_files FORCE ROW LEVEL SECURITY;


CREATE TABLE public.execution_workspace_fences (
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    environment_id text NOT NULL,
    resource_key text NOT NULL,
    access text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    released_at timestamp with time zone,
    CONSTRAINT execution_workspace_fences_access_check CHECK ((access = ANY (ARRAY['read'::text, 'write'::text, 'shared-read'::text, 'shared-write'::text])))
);

ALTER TABLE ONLY public.execution_workspace_fences FORCE ROW LEVEL SECURITY;


CREATE TABLE public.hub_event_clocks (
    organization_id text NOT NULL,
    sequence bigint DEFAULT 0 NOT NULL,
    CONSTRAINT hub_event_clocks_sequence_check CHECK ((sequence >= 0))
);

ALTER TABLE ONLY public.hub_event_clocks FORCE ROW LEVEL SECURITY;


CREATE TABLE public.hub_event_outbox (
    id bigint NOT NULL,
    organization_id text NOT NULL,
    workspace_id text,
    room_id text,
    workflow_id text,
    audience_user_id integer,
    sequence bigint,
    kind text NOT NULL,
    payload jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    job_id text,
    approval_id text,
    direct_thread_id text,
    CONSTRAINT hub_event_outbox_sequence_check CHECK (((sequence IS NULL) OR (sequence > 0))),
    CONSTRAINT hub_event_target CHECK ((((direct_thread_id IS NULL) AND (workspace_id IS NOT NULL) AND ((room_id IS NOT NULL) OR ((job_id IS NOT NULL) AND (audience_user_id IS NOT NULL)) OR ((kind = 'workspace.access.changed'::text) AND (audience_user_id IS NOT NULL) AND (workflow_id IS NULL) AND (approval_id IS NULL)) OR ((kind = ANY (ARRAY['workspace.changed'::text, 'workspace.files.changed'::text])) AND (job_id IS NULL) AND (workflow_id IS NULL) AND (approval_id IS NULL)))) OR ((direct_thread_id IS NOT NULL) AND (audience_user_id IS NOT NULL) AND (workspace_id IS NULL) AND (room_id IS NULL) AND (job_id IS NULL) AND (approval_id IS NULL) AND (workflow_id IS NULL) AND (kind = ANY (ARRAY['team.direct.message'::text, 'team.direct.read'::text]))) OR ((kind = 'team.avatar.updated'::text) AND (direct_thread_id IS NULL) AND (workspace_id IS NULL) AND (room_id IS NULL) AND (job_id IS NULL) AND (approval_id IS NULL) AND (workflow_id IS NULL) AND (audience_user_id IS NULL))))
);

ALTER TABLE ONLY public.hub_event_outbox FORCE ROW LEVEL SECURITY;


ALTER TABLE public.hub_event_outbox ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.hub_event_outbox_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


CREATE TABLE public.knowledge_bases (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT knowledge_bases_name_check CHECK ((length(btrim(name)) > 0))
);

ALTER TABLE ONLY public.knowledge_bases FORCE ROW LEVEL SECURITY;


CREATE TABLE public.knowledge_documents (
    id text NOT NULL,
    organization_id text NOT NULL,
    kb_id text NOT NULL,
    file_name text NOT NULL,
    blob_ref text NOT NULL,
    file_type text DEFAULT ''::text NOT NULL,
    file_size bigint NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT knowledge_documents_file_size_check CHECK (((file_size >= 0) AND (file_size <= '9007199254740991'::bigint))),
    CONSTRAINT knowledge_documents_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'indexed'::text, 'failed'::text])))
);

ALTER TABLE ONLY public.knowledge_documents FORCE ROW LEVEL SECURITY;


CREATE TABLE public.legacy_account_receipts (
    id text NOT NULL,
    source jsonb NOT NULL,
    CONSTRAINT legacy_account_receipts_source_check CHECK (((jsonb_typeof(source) = 'object'::text) AND (octet_length((source)::text) <= 8388608)))
);


CREATE TABLE public.legacy_agent_memories (
    agent_id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    content text NOT NULL,
    version integer NOT NULL,
    source_updated_by text NOT NULL,
    updated_at timestamp with time zone NOT NULL,
    CONSTRAINT legacy_agent_memories_content_check CHECK ((octet_length(content) <= 262144)),
    CONSTRAINT legacy_agent_memories_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.legacy_agent_memories FORCE ROW LEVEL SECURITY;


CREATE TABLE public.legacy_agent_memory_versions (
    id text NOT NULL,
    agent_id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    version integer NOT NULL,
    content text NOT NULL,
    source text NOT NULL,
    created_at timestamp with time zone NOT NULL,
    legacy_source jsonb NOT NULL,
    CONSTRAINT legacy_agent_memory_versions_content_check CHECK ((octet_length(content) <= 262144)),
    CONSTRAINT legacy_agent_memory_versions_legacy_source_check CHECK (((jsonb_typeof(legacy_source) = 'object'::text) AND (octet_length((legacy_source)::text) <= 524288))),
    CONSTRAINT legacy_agent_memory_versions_source_check CHECK ((source = 'legacy-import'::text)),
    CONSTRAINT legacy_agent_memory_versions_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.legacy_agent_memory_versions FORCE ROW LEVEL SECURITY;


CREATE TABLE public.legacy_artifacts (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer,
    parent_table text,
    parent_id text,
    name text NOT NULL,
    kind text NOT NULL,
    blob_ref text NOT NULL,
    sha256 text NOT NULL,
    size bigint NOT NULL,
    source jsonb NOT NULL,
    CONSTRAINT legacy_artifacts_check CHECK ((((user_id IS NOT NULL) AND (parent_table IS NULL) AND (parent_id IS NULL)) OR ((user_id IS NULL) AND (parent_table = ANY (ARRAY['pipeline_runs'::text, 'tasks'::text])) AND (parent_id IS NOT NULL)))),
    CONSTRAINT legacy_artifacts_kind_check CHECK ((kind = ANY (ARRAY['deliverable'::text, 'material'::text, 'evidence'::text]))),
    CONSTRAINT legacy_artifacts_sha256_check CHECK ((sha256 ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT legacy_artifacts_size_check CHECK (((size >= 0) AND (size <= 104857600))),
    CONSTRAINT legacy_artifacts_source_check CHECK (((jsonb_typeof(source) = 'object'::text) AND (octet_length((source)::text) <= 8388608)))
);

ALTER TABLE ONLY public.legacy_artifacts FORCE ROW LEVEL SECURITY;


CREATE TABLE public.legacy_blob_records (
    id bigint NOT NULL,
    organization_id text NOT NULL,
    source jsonb NOT NULL,
    CONSTRAINT legacy_blob_records_source_check CHECK (((jsonb_typeof(source) = 'object'::text) AND (octet_length((source)::text) <= 8388608)))
);

ALTER TABLE ONLY public.legacy_blob_records FORCE ROW LEVEL SECURITY;


CREATE TABLE public.legacy_context_messages (
    id bigint NOT NULL,
    organization_id text NOT NULL,
    run_id text NOT NULL,
    sequence integer NOT NULL,
    role text NOT NULL,
    content text NOT NULL,
    tool_name text,
    tool_call_id text,
    is_error boolean NOT NULL,
    created_at timestamp with time zone NOT NULL,
    CONSTRAINT legacy_context_messages_id_check CHECK (((id >= 1) AND (id <= '9007199254740991'::bigint))),
    CONSTRAINT legacy_context_messages_role_check CHECK ((role = ANY (ARRAY['user'::text, 'assistant'::text, 'toolCall'::text, 'toolResult'::text, 'reasoning'::text, 'finalAnswer'::text, 'userQueued'::text, 'segmentBoundary'::text]))),
    CONSTRAINT legacy_context_messages_sequence_check CHECK ((sequence > 0))
);

ALTER TABLE ONLY public.legacy_context_messages FORCE ROW LEVEL SECURITY;


CREATE TABLE public.legacy_context_runs (
    id text NOT NULL,
    organization_id text NOT NULL,
    session_id text NOT NULL,
    sequence integer NOT NULL,
    state text NOT NULL,
    source jsonb NOT NULL,
    started_at timestamp with time zone NOT NULL,
    ended_at timestamp with time zone NOT NULL,
    CONSTRAINT legacy_context_runs_check CHECK ((ended_at >= started_at)),
    CONSTRAINT legacy_context_runs_sequence_check CHECK ((sequence > 0)),
    CONSTRAINT legacy_context_runs_source_check CHECK (((jsonb_typeof(source) = 'object'::text) AND (octet_length((source)::text) <= 524288))),
    CONSTRAINT legacy_context_runs_state_check CHECK ((state = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text, 'dead_letter'::text])))
);

ALTER TABLE ONLY public.legacy_context_runs FORCE ROW LEVEL SECURITY;


CREATE TABLE public.legacy_context_sessions (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    room_id text,
    agent_id text NOT NULL,
    agent_name text NOT NULL,
    title text,
    source_scope text NOT NULL,
    source jsonb NOT NULL,
    created_at timestamp with time zone NOT NULL,
    closed_at timestamp with time zone,
    deleted_at timestamp with time zone,
    CONSTRAINT legacy_context_sessions_check CHECK (((source_scope = 'group'::text) = (room_id IS NOT NULL))),
    CONSTRAINT legacy_context_sessions_source_check CHECK (((jsonb_typeof(source) = 'object'::text) AND (octet_length((source)::text) <= 524288))),
    CONSTRAINT legacy_context_sessions_source_scope_check CHECK ((source_scope = ANY (ARRAY['private'::text, 'group'::text])))
);

ALTER TABLE ONLY public.legacy_context_sessions FORCE ROW LEVEL SECURITY;


CREATE TABLE public.legacy_security_history (
    source_table text NOT NULL,
    source_id text NOT NULL,
    organization_id text NOT NULL,
    payload jsonb NOT NULL,
    CONSTRAINT legacy_security_history_payload_check CHECK (((jsonb_typeof(payload) = 'object'::text) AND (octet_length((payload)::text) <= 6291456))),
    CONSTRAINT legacy_security_history_source_table_check CHECK ((source_table = ANY (ARRAY['approval_requests'::text, 'run_grants'::text, 'policy_decisions'::text, 'events'::text, 'event_outbox'::text, 'workspace_run_leases'::text, 'sandbox_instances'::text, 'sandbox_run_bindings'::text, 'remote_tool_runs'::text, 'remote_tool_calls'::text, 'team_room_agent_jobs'::text, 'cloud_tool_tasks'::text, 'desktop_execution_nodes'::text, 'mobile_client_presence'::text, 'agent_device_workspace_grants'::text, 'device_workspace_file_access'::text, 'remote_tool_bindings'::text, 'cloud_sandbox_bindings'::text, 'private_execution_bindings'::text, 'private_execution_tasks'::text, 'private_execution_commands'::text, 'private_execution_continuations'::text, 'hub_conversation_requests'::text, 'agent_memory_calls'::text, 'cloud_tool_contexts'::text, 'remote_project_memory_consents'::text, 'private_session_permissions'::text, 'private_followup_receipts'::text, 'followup_tool_receipts'::text, 'followup_check_results'::text])))
);

ALTER TABLE ONLY public.legacy_security_history FORCE ROW LEVEL SECURITY;


CREATE TABLE public.legacy_state_history (
    organization_id text NOT NULL,
    source_table text NOT NULL,
    source_id text NOT NULL,
    user_id integer,
    room_id text,
    source jsonb NOT NULL,
    CONSTRAINT legacy_state_history_check CHECK (((user_id IS NULL) <> (room_id IS NULL))),
    CONSTRAINT legacy_state_history_source_check CHECK (((jsonb_typeof(source) = 'object'::text) AND (octet_length((source)::text) <= 8388608))),
    CONSTRAINT legacy_state_history_source_table_check CHECK ((source_table = ANY (ARRAY['agent_homes'::text, 'cloud_tool_settings'::text, 'private_followups'::text, 'room_followups'::text, 'notifications'::text])))
);

ALTER TABLE ONLY public.legacy_state_history FORCE ROW LEVEL SECURITY;


CREATE TABLE public.legacy_work_readers (
    organization_id text NOT NULL,
    source_table text NOT NULL,
    source_id text NOT NULL,
    user_id integer NOT NULL,
    requires_manager boolean NOT NULL,
    room_ids text[] NOT NULL,
    manage_workspace_ids text[] NOT NULL
);

ALTER TABLE ONLY public.legacy_work_readers FORCE ROW LEVEL SECURITY;


CREATE TABLE public.legacy_work_records (
    organization_id text NOT NULL,
    source_table text NOT NULL,
    source_id text NOT NULL,
    run_id text NOT NULL,
    source jsonb NOT NULL,
    CONSTRAINT legacy_work_records_source_check CHECK (((jsonb_typeof(source) = 'object'::text) AND (octet_length((source)::text) <= 8388608))),
    CONSTRAINT legacy_work_records_source_table_check CHECK ((source_table = ANY (ARRAY['pipeline_runs'::text, 'work_items'::text, 'tasks'::text, 'node_activations'::text, 'edge_traversals'::text, 'graph_commands'::text, 'task_transitions'::text, 'task_approvals'::text, 'work_item_messages'::text, 'work_assistant_delegations'::text, 'room_workflow_runs'::text, 'team_room_work_items'::text])))
);

ALTER TABLE ONLY public.legacy_work_records FORCE ROW LEVEL SECURITY;


CREATE TABLE public.llm_providers (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer,
    kind text NOT NULL,
    name text NOT NULL,
    base_url text DEFAULT ''::text NOT NULL,
    models jsonb DEFAULT '[]'::jsonb NOT NULL,
    model_capabilities jsonb DEFAULT '{}'::jsonb NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    credential jsonb,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT llm_providers_credential_check CHECK (((credential IS NULL) OR (jsonb_typeof(credential) = 'object'::text))),
    CONSTRAINT llm_providers_kind_check CHECK ((kind = ANY (ARRAY['openai'::text, 'anthropic'::text, 'deepseek'::text, 'dashscope'::text, 'ollama'::text, 'vllm'::text, 'custom'::text]))),
    CONSTRAINT llm_providers_model_capabilities_check CHECK ((jsonb_typeof(model_capabilities) = 'object'::text)),
    CONSTRAINT llm_providers_models_check CHECK ((jsonb_typeof(models) = 'array'::text)),
    CONSTRAINT llm_providers_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 120))),
    CONSTRAINT llm_providers_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.llm_providers FORCE ROW LEVEL SECURITY;


CREATE TABLE public.memberships (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    role text DEFAULT 'member'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    access_version integer DEFAULT 1 NOT NULL,
    CONSTRAINT memberships_access_version_check CHECK ((access_version > 0))
);


CREATE TABLE public.memory_calls (
    organization_id text CONSTRAINT agent_memory_calls_organization_id_not_null NOT NULL,
    user_id integer CONSTRAINT agent_memory_calls_user_id_not_null NOT NULL,
    job_id text CONSTRAINT agent_memory_calls_job_id_not_null NOT NULL,
    attempt integer CONSTRAINT agent_memory_calls_attempt_not_null NOT NULL,
    call_id text CONSTRAINT agent_memory_calls_call_id_not_null NOT NULL,
    digest text CONSTRAINT agent_memory_calls_digest_not_null NOT NULL,
    receipt jsonb CONSTRAINT agent_memory_calls_receipt_not_null NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() CONSTRAINT agent_memory_calls_created_at_not_null NOT NULL,
    CONSTRAINT agent_memory_calls_call_id_check CHECK (((octet_length(call_id) >= 1) AND (octet_length(call_id) <= 256))),
    CONSTRAINT agent_memory_calls_digest_check CHECK ((digest ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT agent_memory_calls_receipt_check CHECK (((jsonb_typeof(receipt) = 'object'::text) AND (octet_length((receipt)::text) <= 131072)))
);

ALTER TABLE ONLY public.memory_calls FORCE ROW LEVEL SECURITY;


CREATE TABLE public.messages (
    id bigint NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    run_id text NOT NULL,
    sequence integer NOT NULL,
    role text NOT NULL,
    content text NOT NULL,
    tool_name text,
    tool_call_id text,
    is_error boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT messages_id_check CHECK ((id <= '9007199254740991'::bigint)),
    CONSTRAINT messages_role_check CHECK ((role = ANY (ARRAY['user'::text, 'assistant'::text, 'toolCall'::text, 'toolResult'::text, 'reasoning'::text, 'finalAnswer'::text, 'userQueued'::text, 'segmentBoundary'::text]))),
    CONSTRAINT messages_sequence_check CHECK ((sequence > 0))
);

ALTER TABLE ONLY public.messages FORCE ROW LEVEL SECURITY;


ALTER TABLE public.messages ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.messages_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


CREATE TABLE public.mobile_device_presence (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    device_id uuid NOT NULL,
    platform text NOT NULL,
    last_seen_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    membership_version integer NOT NULL,
    user_token_version integer NOT NULL,
    CONSTRAINT mobile_device_presence_platform_check CHECK ((platform = ANY (ARRAY['android'::text, 'ios'::text, 'web'::text])))
);

ALTER TABLE ONLY public.mobile_device_presence FORCE ROW LEVEL SECURITY;


CREATE TABLE public.model_usage (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    job_id text,
    attempt integer,
    agent_id text,
    room_id text,
    funding_organization_id text NOT NULL,
    provider_id text NOT NULL,
    provider_version integer,
    model text NOT NULL,
    reported_model text,
    funding text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    input_tokens bigint,
    output_tokens bigint,
    cache_read_tokens bigint,
    cache_write_tokens bigint,
    completion_token_hash text,
    result_hash text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    completed_at timestamp with time zone,
    deadline_at timestamp with time zone,
    official_pool boolean DEFAULT false NOT NULL,
    purpose text DEFAULT 'execution'::text NOT NULL,
    legacy_source jsonb,
    legacy_counted boolean DEFAULT true NOT NULL,
    CONSTRAINT model_usage_cache_read_tokens_check CHECK (((cache_read_tokens >= 0) AND (cache_read_tokens <= '9007199254740991'::bigint))),
    CONSTRAINT model_usage_cache_write_tokens_check CHECK (((cache_write_tokens >= 0) AND (cache_write_tokens <= '9007199254740991'::bigint))),
    CONSTRAINT model_usage_completion_token_hash_check CHECK ((completion_token_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT model_usage_funding_check CHECK ((funding = ANY (ARRAY['shared'::text, 'personal'::text]))),
    CONSTRAINT model_usage_history_shape CHECK ((((purpose <> 'legacy'::text) AND (legacy_source IS NULL) AND legacy_counted AND (completion_token_hash IS NOT NULL) AND (provider_version IS NOT NULL) AND (deadline_at IS NOT NULL) AND ((status = 'active'::text) = (completed_at IS NULL))) OR ((purpose = 'legacy'::text) AND (legacy_source IS NOT NULL) AND (status <> 'active'::text) AND (completion_token_hash IS NULL) AND (provider_version IS NULL) AND (deadline_at IS NULL) AND (result_hash IS NULL) AND (reported_model IS NULL) AND (organization_id = funding_organization_id)))),
    CONSTRAINT model_usage_input_tokens_check CHECK (((input_tokens >= 0) AND (input_tokens <= '9007199254740991'::bigint))),
    CONSTRAINT model_usage_legacy_source_check CHECK (((legacy_source IS NULL) OR ((jsonb_typeof(legacy_source) = 'object'::text) AND (octet_length((legacy_source)::text) <= 16384)))),
    CONSTRAINT model_usage_output_tokens_check CHECK (((output_tokens >= 0) AND (output_tokens <= '9007199254740991'::bigint))),
    CONSTRAINT model_usage_source CHECK ((((purpose = 'execution'::text) AND (job_id IS NOT NULL) AND (attempt IS NOT NULL) AND (agent_id IS NOT NULL)) OR ((purpose = 'workflow_draft'::text) AND (job_id IS NULL) AND (attempt IS NULL) AND (agent_id IS NULL) AND (room_id IS NOT NULL) AND (funding = 'shared'::text) AND (funding_organization_id = organization_id)) OR ((purpose = 'legacy'::text) AND (job_id IS NULL) AND (attempt IS NULL)))),
    CONSTRAINT model_usage_status_check CHECK ((status = ANY (ARRAY['active'::text, 'completed'::text, 'failed'::text, 'cancelled'::text, 'interrupted'::text])))
);

ALTER TABLE ONLY public.model_usage FORCE ROW LEVEL SECURITY;


CREATE TABLE public.native_runtime_configurations (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    target_hash text NOT NULL,
    configuration jsonb NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT native_runtime_configurations_configuration_check CHECK (((jsonb_typeof(configuration) = 'object'::text) AND (octet_length((configuration)::text) < 8192))),
    CONSTRAINT native_runtime_configurations_target_hash_check CHECK ((target_hash ~ '^[a-f0-9]{64}$'::text))
);

ALTER TABLE ONLY public.native_runtime_configurations FORCE ROW LEVEL SECURITY;


CREATE TABLE public.native_runtime_connections (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    node_id text NOT NULL,
    harness_kind text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    revoked_at timestamp with time zone,
    CONSTRAINT native_runtime_connections_harness_kind_check CHECK ((harness_kind = 'codex'::text))
);

ALTER TABLE ONLY public.native_runtime_connections FORCE ROW LEVEL SECURITY;


CREATE TABLE public.native_runtime_tasks (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    agent_id text NOT NULL,
    session_id text NOT NULL,
    node_id text NOT NULL,
    node_epoch uuid NOT NULL,
    connection_id text NOT NULL,
    workspace_grant_id text NOT NULL,
    request_id text NOT NULL,
    message text NOT NULL,
    target jsonb NOT NULL,
    configuration jsonb NOT NULL,
    state text DEFAULT 'queued'::text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    deadline_at timestamp with time zone NOT NULL,
    lease_until timestamp with time zone,
    ended_at timestamp with time zone,
    grant_json jsonb,
    report_json jsonb,
    reviewed_at timestamp with time zone,
    policy_workspace_id text,
    policy_started_at timestamp with time zone,
    CONSTRAINT native_runtime_tasks_check CHECK (((state = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text, 'unknown'::text])) = (ended_at IS NOT NULL))),
    CONSTRAINT native_runtime_tasks_configuration_check CHECK ((jsonb_typeof(configuration) = 'object'::text)),
    CONSTRAINT native_runtime_tasks_message_check CHECK (((octet_length(message) >= 1) AND (octet_length(message) <= 1048576))),
    CONSTRAINT native_runtime_tasks_request_id_check CHECK (((length(request_id) >= 1) AND (length(request_id) <= 160))),
    CONSTRAINT native_runtime_tasks_state_check CHECK ((state = ANY (ARRAY['queued'::text, 'running'::text, 'cancelling'::text, 'completed'::text, 'failed'::text, 'cancelled'::text, 'unknown'::text]))),
    CONSTRAINT native_runtime_tasks_target_check CHECK ((jsonb_typeof(target) = 'object'::text)),
    CONSTRAINT native_task_review_terminal CHECK (((reviewed_at IS NULL) OR ((state = 'cancelled'::text) AND (ended_at IS NOT NULL))))
);

ALTER TABLE ONLY public.native_runtime_tasks FORCE ROW LEVEL SECURITY;


CREATE TABLE public.official_model_models (
    organization_id text NOT NULL,
    provider_id text NOT NULL,
    model text NOT NULL
);

ALTER TABLE ONLY public.official_model_models FORCE ROW LEVEL SECURITY;


CREATE TABLE public.official_model_settings (
    organization_id text NOT NULL,
    provider_id text NOT NULL,
    model text NOT NULL,
    user_daily_requests integer NOT NULL,
    org_daily_requests integer NOT NULL,
    concurrent_requests integer NOT NULL,
    task_requests integer NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    max_output_tokens integer DEFAULT 8192 NOT NULL,
    CONSTRAINT official_model_settings_concurrent_requests_check CHECK (((concurrent_requests >= 1) AND (concurrent_requests <= 32))),
    CONSTRAINT official_model_settings_max_output_tokens_check CHECK (((max_output_tokens >= 1024) AND (max_output_tokens <= 32768))),
    CONSTRAINT official_model_settings_org_daily_requests_check CHECK (((org_daily_requests >= 1) AND (org_daily_requests <= 100000))),
    CONSTRAINT official_model_settings_task_requests_check CHECK (((task_requests >= 1) AND (task_requests <= 100000))),
    CONSTRAINT official_model_settings_user_daily_requests_check CHECK (((user_daily_requests >= 1) AND (user_daily_requests <= 100000))),
    CONSTRAINT official_model_settings_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.official_model_settings FORCE ROW LEVEL SECURITY;


CREATE TABLE public.official_template_installs (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    template_id text NOT NULL,
    version text NOT NULL,
    agent_ids jsonb NOT NULL,
    room_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT official_template_installs_agent_ids_check CHECK ((jsonb_typeof(agent_ids) = 'array'::text))
);

ALTER TABLE ONLY public.official_template_installs FORCE ROW LEVEL SECURITY;


CREATE TABLE public.organization_invitations (
    id text NOT NULL,
    organization_id text NOT NULL,
    token_hash text NOT NULL,
    username text,
    role text NOT NULL,
    invited_by integer NOT NULL,
    accepted_by integer,
    status text DEFAULT 'pending'::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    CONSTRAINT organization_invitations_role_check CHECK ((role = ANY (ARRAY['member'::text, 'admin'::text]))),
    CONSTRAINT organization_invitations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'declined'::text, 'revoked'::text])))
);


CREATE TABLE public.organizations (
    id text NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


CREATE TABLE public.pipeline_definition_events (
    id text NOT NULL,
    sequence bigint NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    definition_id text NOT NULL,
    version integer NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pipeline_definition_events_kind_check CHECK ((kind = ANY (ARRAY['created'::text, 'updated'::text, 'retired'::text, 'restored'::text])))
);

ALTER TABLE ONLY public.pipeline_definition_events FORCE ROW LEVEL SECURITY;


ALTER TABLE public.pipeline_definition_events ALTER COLUMN sequence ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.pipeline_definition_events_sequence_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


CREATE TABLE public.pipeline_definition_versions (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    definition_id text NOT NULL,
    version integer NOT NULL,
    name text NOT NULL,
    graph jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pipeline_definition_versions_graph_check CHECK (((jsonb_typeof(graph) = 'object'::text) AND (octet_length((graph)::text) <= 262144))),
    CONSTRAINT pipeline_definition_versions_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 160))),
    CONSTRAINT pipeline_definition_versions_version_check CHECK (((version >= 1) AND (version <= 200)))
);

ALTER TABLE ONLY public.pipeline_definition_versions FORCE ROW LEVEL SECURITY;


CREATE TABLE public.pipeline_definitions (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    name text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    request_id text NOT NULL,
    payload_hash text NOT NULL,
    archived_at timestamp with time zone,
    revision integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT pipeline_definitions_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 160))),
    CONSTRAINT pipeline_definitions_revision_check CHECK ((revision > 0)),
    CONSTRAINT pipeline_definitions_version_check CHECK (((version >= 1) AND (version <= 200)))
);

ALTER TABLE ONLY public.pipeline_definitions FORCE ROW LEVEL SECURITY;


CREATE TABLE public.retired_agents (
    agent_id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL
);

ALTER TABLE ONLY public.retired_agents FORCE ROW LEVEL SECURITY;


CREATE TABLE public.room_agent_memories (
    organization_id text NOT NULL,
    room_id text NOT NULL,
    workspace_id text NOT NULL,
    agent_id text NOT NULL,
    owner_user_id integer NOT NULL,
    grant_id uuid NOT NULL,
    member_version integer NOT NULL,
    memory_entries jsonb NOT NULL,
    CONSTRAINT room_agent_memories_member_version_check CHECK ((member_version > 0)),
    CONSTRAINT room_agent_memories_memory_entries_check CHECK (((jsonb_typeof(memory_entries) = 'array'::text) AND (jsonb_array_length(memory_entries) <= 512) AND (octet_length((memory_entries)::text) <= 524288)))
);

ALTER TABLE ONLY public.room_agent_memories FORCE ROW LEVEL SECURITY;


CREATE TABLE public.room_agent_memory_versions (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    organization_id text NOT NULL,
    room_id text NOT NULL,
    workspace_id text NOT NULL,
    agent_id text NOT NULL,
    owner_user_id integer NOT NULL,
    grant_id uuid NOT NULL,
    member_version integer NOT NULL,
    memory_entries jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT room_agent_memory_versions_member_version_check CHECK ((member_version > 0)),
    CONSTRAINT room_agent_memory_versions_memory_entries_check CHECK (((jsonb_typeof(memory_entries) = 'array'::text) AND (jsonb_array_length(memory_entries) <= 512) AND (octet_length((memory_entries)::text) <= 524288)))
);

ALTER TABLE ONLY public.room_agent_memory_versions FORCE ROW LEVEL SECURITY;


CREATE TABLE public.room_agent_skill_versions (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    organization_id text NOT NULL,
    room_id text NOT NULL,
    workspace_id text NOT NULL,
    agent_id text NOT NULL,
    owner_user_id integer NOT NULL,
    member_grant_id uuid NOT NULL,
    member_version integer NOT NULL,
    skill_grants jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT room_agent_skill_versions_member_version_check CHECK ((member_version > 0)),
    CONSTRAINT room_agent_skill_versions_skill_grants_check CHECK (((jsonb_typeof(skill_grants) = 'array'::text) AND (jsonb_array_length(skill_grants) <= 64) AND (octet_length((skill_grants)::text) <= 131072)))
);

ALTER TABLE ONLY public.room_agent_skill_versions FORCE ROW LEVEL SECURITY;


CREATE TABLE public.room_agent_skills (
    organization_id text NOT NULL,
    room_id text NOT NULL,
    workspace_id text NOT NULL,
    agent_id text NOT NULL,
    owner_user_id integer NOT NULL,
    member_grant_id uuid NOT NULL,
    member_version integer NOT NULL,
    item_id text NOT NULL,
    version_id text NOT NULL,
    portable_binding_id text NOT NULL,
    portable_grant_id uuid NOT NULL,
    portable_revision integer NOT NULL,
    review_revision integer NOT NULL,
    catalog_epoch integer NOT NULL,
    version text NOT NULL,
    sha256 text NOT NULL,
    name text NOT NULL,
    CONSTRAINT room_agent_skills_catalog_epoch_check CHECK ((catalog_epoch > 0)),
    CONSTRAINT room_agent_skills_member_version_check CHECK ((member_version > 0)),
    CONSTRAINT room_agent_skills_name_check CHECK (((length(name) >= 1) AND (length(name) <= 200))),
    CONSTRAINT room_agent_skills_portable_revision_check CHECK ((portable_revision > 0)),
    CONSTRAINT room_agent_skills_review_revision_check CHECK ((review_revision > 0)),
    CONSTRAINT room_agent_skills_sha256_check CHECK ((sha256 ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT room_agent_skills_version_check CHECK (((length(version) >= 1) AND (length(version) <= 128)))
);

ALTER TABLE ONLY public.room_agent_skills FORCE ROW LEVEL SECURITY;


CREATE TABLE public.room_execution_settings (
    organization_id text NOT NULL,
    room_id text NOT NULL,
    workspace_id text NOT NULL,
    agent_id text NOT NULL,
    owner_user_id integer NOT NULL,
    member_grant_id uuid NOT NULL,
    owner_epoch integer NOT NULL,
    model_binding_id uuid NOT NULL,
    model_binding_version integer NOT NULL,
    enabled boolean NOT NULL,
    consent_id uuid NOT NULL,
    version integer NOT NULL,
    read_only boolean DEFAULT true NOT NULL,
    permission_mode text DEFAULT 'request'::text NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    network_enabled boolean DEFAULT false NOT NULL,
    authority_version integer NOT NULL,
    CONSTRAINT room_execution_settings_check CHECK (((NOT read_only) OR (permission_mode = 'request'::text))),
    CONSTRAINT room_execution_settings_model_binding_version_check CHECK ((model_binding_version > 0)),
    CONSTRAINT room_execution_settings_owner_epoch_check CHECK ((owner_epoch > 0)),
    CONSTRAINT room_execution_settings_permission_mode_check CHECK ((permission_mode = ANY (ARRAY['request'::text, 'auto'::text, 'full'::text]))),
    CONSTRAINT room_execution_settings_version_check CHECK ((version > 0)),
    CONSTRAINT room_network_requires_write CHECK (((NOT network_enabled) OR (NOT read_only))),
    CONSTRAINT room_permission_modes CHECK ((permission_mode = ANY (ARRAY['request'::text, 'full'::text])))
);

ALTER TABLE ONLY public.room_execution_settings FORCE ROW LEVEL SECURITY;


CREATE TABLE public.room_relay_calls (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    room_id text NOT NULL,
    source_job_id text NOT NULL,
    source_attempt integer NOT NULL,
    tool_call_id text NOT NULL,
    payload_hash text NOT NULL,
    message_id text NOT NULL,
    child_job_id text,
    root_job_id text NOT NULL,
    hop integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT room_relay_calls_hop_check CHECK (((hop >= 1) AND (hop <= 8))),
    CONSTRAINT room_relay_calls_payload_hash_check CHECK ((payload_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT room_relay_calls_tool_call_id_check CHECK (((octet_length(tool_call_id) >= 1) AND (octet_length(tool_call_id) <= 256)))
);

ALTER TABLE ONLY public.room_relay_calls FORCE ROW LEVEL SECURITY;


CREATE TABLE public.runs (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    session_id text NOT NULL,
    request_id text NOT NULL,
    sequence integer NOT NULL,
    payload_hash text NOT NULL,
    state text NOT NULL,
    started_at timestamp with time zone DEFAULT now() NOT NULL,
    ended_at timestamp with time zone DEFAULT now() NOT NULL,
    execution_job_id text,
    execution_attempt integer,
    legacy_source jsonb,
    failure_code text,
    failure_message text,
    CONSTRAINT run_execution_pair CHECK (((execution_job_id IS NULL) = (execution_attempt IS NULL))),
    CONSTRAINT runs_legacy_execution_separation CHECK (((legacy_source IS NULL) OR ((execution_job_id IS NULL) AND (execution_attempt IS NULL)))),
    CONSTRAINT runs_legacy_source_check CHECK (((legacy_source IS NULL) OR ((jsonb_typeof(legacy_source) = 'object'::text) AND (octet_length((legacy_source)::text) <= 1048576)))),
    CONSTRAINT runs_payload_hash_check CHECK ((payload_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT runs_sequence_check CHECK ((sequence > 0)),
    CONSTRAINT runs_state_check CHECK ((state = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text])))
);

ALTER TABLE ONLY public.runs FORCE ROW LEVEL SECURITY;


CREATE TABLE public.runtime_alert_acknowledgements (
    event_id bigint NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    acknowledged_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

ALTER TABLE ONLY public.runtime_alert_acknowledgements FORCE ROW LEVEL SECURITY;


CREATE TABLE public.runtime_audit_events (
    id bigint NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    ts timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    action text NOT NULL,
    object_type text NOT NULL,
    object_id text NOT NULL,
    run_id text,
    workspace_id text,
    agent_id text,
    room_id text,
    payload jsonb DEFAULT '{}'::jsonb NOT NULL,
    CONSTRAINT runtime_audit_events_payload_check CHECK (((jsonb_typeof(payload) = 'object'::text) AND (octet_length((payload)::text) <= 8192)))
);

ALTER TABLE ONLY public.runtime_audit_events FORCE ROW LEVEL SECURITY;


ALTER TABLE public.runtime_audit_events ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.runtime_audit_events_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


CREATE TABLE public.runtime_external_events (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    event_id bigint NOT NULL,
    organization_id text NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    attempts integer DEFAULT 0 NOT NULL,
    available_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    lease_token uuid,
    lease_owner uuid,
    lease_until timestamp with time zone,
    delivered_at timestamp with time zone,
    last_error text,
    CONSTRAINT runtime_external_events_attempts_check CHECK (((attempts >= 0) AND (attempts <= 10))),
    CONSTRAINT runtime_external_events_check CHECK (((status = 'processing'::text) = ((lease_token IS NOT NULL) AND (lease_owner IS NOT NULL) AND (lease_until IS NOT NULL)))),
    CONSTRAINT runtime_external_events_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'failed'::text, 'dead_letter'::text, 'delivered'::text])))
);

ALTER TABLE ONLY public.runtime_external_events FORCE ROW LEVEL SECURITY;


CREATE TABLE public.session_context_checkpoints (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    agent_id text NOT NULL,
    session_id text NOT NULL,
    through_run integer NOT NULL,
    summary text NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT session_context_checkpoints_summary_check CHECK (((octet_length(summary) >= 1) AND (octet_length(summary) <= 32768))),
    CONSTRAINT session_context_checkpoints_through_run_check CHECK ((through_run >= 0))
);

ALTER TABLE ONLY public.session_context_checkpoints FORCE ROW LEVEL SECURITY;


CREATE TABLE public.session_execution_settings (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    agent_id text NOT NULL,
    session_id text NOT NULL,
    workspace_id text NOT NULL,
    enabled boolean DEFAULT false NOT NULL,
    consent_id uuid DEFAULT gen_random_uuid() NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    read_only boolean DEFAULT true NOT NULL,
    project_memory boolean DEFAULT false NOT NULL,
    permission_mode text DEFAULT 'request'::text NOT NULL,
    network_enabled boolean DEFAULT false NOT NULL,
    model_binding_id uuid DEFAULT gen_random_uuid() NOT NULL,
    provider_id text,
    provider_organization_id text,
    model text,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    device_grant_id text,
    device_grant_version integer,
    device_grant_token uuid,
    device_node_epoch uuid,
    device_mode text,
    authority_version integer NOT NULL,
    CONSTRAINT session_cloud_permission_modes CHECK (((device_grant_id IS NOT NULL) OR (permission_mode = ANY (ARRAY['request'::text, 'full'::text])))),
    CONSTRAINT session_device_selection_complete CHECK ((((device_grant_id IS NULL) AND (device_grant_version IS NULL) AND (device_grant_token IS NULL) AND (device_node_epoch IS NULL) AND (device_mode IS NULL)) OR ((device_grant_id IS NOT NULL) AND (device_grant_version IS NOT NULL) AND (device_grant_version > 0) AND (device_grant_token IS NOT NULL) AND (device_node_epoch IS NOT NULL) AND (device_mode IS NOT NULL) AND (device_mode = ANY (ARRAY['cloud_loop'::text, 'device_loop'::text]))))),
    CONSTRAINT session_execution_settings_check CHECK (((NOT read_only) OR ((permission_mode = 'request'::text) AND (NOT network_enabled)))),
    CONSTRAINT session_execution_settings_check1 CHECK ((((provider_id IS NULL) AND (provider_organization_id IS NULL) AND (model IS NULL)) OR ((provider_id IS NOT NULL) AND (provider_organization_id IS NOT NULL) AND (model IS NOT NULL) AND ((octet_length(model) >= 1) AND (octet_length(model) <= 256))))),
    CONSTRAINT session_execution_settings_permission_mode_check CHECK ((permission_mode = ANY (ARRAY['request'::text, 'auto'::text, 'full'::text]))),
    CONSTRAINT session_execution_settings_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.session_execution_settings FORCE ROW LEVEL SECURITY;


CREATE TABLE public.sessions (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    agent_id text NOT NULL,
    workspace_id text NOT NULL,
    title text,
    scope text DEFAULT 'private'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    last_sequence integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    closed_at timestamp with time zone,
    workspace_visibility text DEFAULT 'personal'::text NOT NULL,
    request_id text,
    deleted_at timestamp with time zone,
    last_read_message_id bigint DEFAULT 0 NOT NULL,
    CONSTRAINT sessions_last_read_message_id_check CHECK ((last_read_message_id >= 0)),
    CONSTRAINT sessions_last_sequence_check CHECK ((last_sequence >= 0)),
    CONSTRAINT sessions_request_id_check CHECK (((request_id IS NULL) OR ((octet_length(request_id) >= 1) AND (octet_length(request_id) <= 200)))),
    CONSTRAINT sessions_scope_check CHECK ((scope = 'private'::text)),
    CONSTRAINT sessions_version_check CHECK ((version > 0)),
    CONSTRAINT sessions_workspace_visibility_check CHECK ((workspace_visibility = 'personal'::text))
);

ALTER TABLE ONLY public.sessions FORCE ROW LEVEL SECURITY;


CREATE TABLE public.synbeat_legacy_imports (
    fingerprint text NOT NULL,
    report jsonb NOT NULL,
    imported_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT synbeat_legacy_imports_fingerprint_check CHECK ((fingerprint ~ '^[a-f0-9]{64}$'::text))
);


CREATE TABLE public.team_contacts (
    id bigint NOT NULL,
    organization_id text NOT NULL,
    owner_user_id integer NOT NULL,
    contact_user_id integer NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT team_contacts_check CHECK ((owner_user_id <> contact_user_id))
);

ALTER TABLE ONLY public.team_contacts FORCE ROW LEVEL SECURITY;


ALTER TABLE public.team_contacts ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.team_contacts_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


CREATE TABLE public.team_management_calls (
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    room_id text NOT NULL,
    job_id text NOT NULL,
    attempt integer NOT NULL,
    call_id text NOT NULL,
    payload_hash text NOT NULL,
    action text NOT NULL,
    target_agent_id text,
    message_id text NOT NULL,
    result jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT team_management_calls_action_check CHECK ((action = ANY (ARRAY['create'::text, 'invite'::text, 'remove'::text, 'update_team'::text, 'update_member'::text]))),
    CONSTRAINT team_management_calls_call_id_check CHECK (((octet_length(call_id) >= 1) AND (octet_length(call_id) <= 256))),
    CONSTRAINT team_management_calls_payload_hash_check CHECK ((payload_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT team_management_calls_result_check CHECK (((jsonb_typeof(result) = 'object'::text) AND (octet_length((result)::text) <= 8192)))
);

ALTER TABLE ONLY public.team_management_calls FORCE ROW LEVEL SECURITY;


CREATE TABLE public.team_room_agents (
    organization_id text NOT NULL,
    room_id text NOT NULL,
    workspace_id text NOT NULL,
    agent_id text NOT NULL,
    owner_user_id integer NOT NULL,
    display_name text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    grant_id uuid DEFAULT gen_random_uuid() NOT NULL,
    harness_kind text DEFAULT ''::text NOT NULL,
    legacy_source jsonb,
    CONSTRAINT team_room_agents_harness_kind_check CHECK ((length(harness_kind) <= 128)),
    CONSTRAINT team_room_agents_legacy_source_check CHECK (((legacy_source IS NULL) OR ((jsonb_typeof(legacy_source) = 'object'::text) AND (octet_length((legacy_source)::text) <= 524288)))),
    CONSTRAINT team_room_agents_status_check CHECK ((status = ANY (ARRAY['active'::text, 'removed'::text]))),
    CONSTRAINT team_room_agents_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.team_room_agents FORCE ROW LEVEL SECURITY;


CREATE TABLE public.team_room_invitations (
    id text NOT NULL,
    organization_id text NOT NULL,
    room_id text NOT NULL,
    workspace_id text NOT NULL,
    token_hash text NOT NULL,
    invited_by integer NOT NULL,
    join_organization boolean NOT NULL,
    membership_version integer NOT NULL,
    workspace_version integer NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    accepted_by integer,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    expires_at timestamp with time zone DEFAULT (clock_timestamp() + '7 days'::interval) NOT NULL,
    CONSTRAINT team_room_invitations_check CHECK (((status = 'accepted'::text) = (accepted_by IS NOT NULL))),
    CONSTRAINT team_room_invitations_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'revoked'::text]))),
    CONSTRAINT team_room_invitations_token_hash_check CHECK ((token_hash ~ '^[a-f0-9]{64}$'::text))
);

ALTER TABLE ONLY public.team_room_invitations FORCE ROW LEVEL SECURITY;


CREATE TABLE public.team_room_memory_proposals (
    id text NOT NULL,
    organization_id text NOT NULL,
    room_id text NOT NULL,
    workspace_id text NOT NULL,
    request_id text NOT NULL,
    request_digest text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    status text DEFAULT 'draft'::text NOT NULL,
    base_content text NOT NULL,
    base_sha256 text NOT NULL,
    proposed_content text NOT NULL,
    generation_mode text NOT NULL,
    generator_label text,
    source_proposal_id text,
    source_from_sequence integer DEFAULT 0 NOT NULL,
    source_to_sequence integer DEFAULT 0 NOT NULL,
    source_message_ids jsonb DEFAULT '[]'::jsonb NOT NULL,
    source_job_id text,
    source_attempt integer,
    created_by_user_id integer NOT NULL,
    created_by text NOT NULL,
    reviewed_by_user_id integer,
    reviewed_by text,
    reviewed_at timestamp with time zone,
    applied_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT team_room_memory_proposals_base_content_check CHECK ((octet_length(base_content) <= 524288)),
    CONSTRAINT team_room_memory_proposals_base_sha256_check CHECK ((base_sha256 ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT team_room_memory_proposals_check CHECK ((source_to_sequence >= source_from_sequence)),
    CONSTRAINT team_room_memory_proposals_check1 CHECK (((source_job_id IS NULL) = (source_attempt IS NULL))),
    CONSTRAINT team_room_memory_proposals_generation_mode_check CHECK ((generation_mode = ANY (ARRAY['manual'::text, 'extractive'::text, 'model_summarized'::text, 'rollback'::text, 'agent'::text]))),
    CONSTRAINT team_room_memory_proposals_proposed_content_check CHECK ((octet_length(proposed_content) <= 524288)),
    CONSTRAINT team_room_memory_proposals_request_digest_check CHECK ((request_digest ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT team_room_memory_proposals_request_id_check CHECK (((octet_length(request_id) >= 1) AND (octet_length(request_id) <= 200))),
    CONSTRAINT team_room_memory_proposals_source_from_sequence_check CHECK ((source_from_sequence >= 0)),
    CONSTRAINT team_room_memory_proposals_source_message_ids_check CHECK (((jsonb_typeof(source_message_ids) = 'array'::text) AND (jsonb_array_length(source_message_ids) <= 80))),
    CONSTRAINT team_room_memory_proposals_status_check CHECK ((status = ANY (ARRAY['draft'::text, 'applied'::text, 'rejected'::text, 'superseded'::text]))),
    CONSTRAINT team_room_memory_proposals_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.team_room_memory_proposals FORCE ROW LEVEL SECURITY;


CREATE TABLE public.team_room_messages (
    id text NOT NULL,
    organization_id text NOT NULL,
    room_id text NOT NULL,
    sequence integer NOT NULL,
    sender_user_id integer,
    request_id text NOT NULL,
    payload_hash text NOT NULL,
    body text NOT NULL,
    reply_to_message_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sender_type text DEFAULT 'human'::text NOT NULL,
    sender_agent_id text,
    execution_job_id text,
    execution_attempt integer,
    execution_state text,
    relay_target_agent_id text,
    relay_intent text,
    relay_hop integer,
    background_quiet boolean DEFAULT false NOT NULL,
    team_action text,
    announcement_text text,
    announcement_notify boolean DEFAULT false NOT NULL,
    legacy_source jsonb,
    attachments jsonb DEFAULT '[]'::jsonb NOT NULL,
    work_delegation_id text,
    workflow_node_id text,
    mention_entities jsonb,
    CONSTRAINT room_message_execution_shape CHECK ((((sender_type = 'human'::text) AND (sender_agent_id IS NULL) AND (execution_job_id IS NULL) AND (execution_attempt IS NULL) AND (execution_state IS NULL) AND (relay_target_agent_id IS NULL) AND (relay_intent IS NULL) AND (relay_hop IS NULL) AND (team_action IS NULL)) OR ((sender_type = 'agent'::text) AND (sender_agent_id IS NOT NULL) AND (execution_job_id IS NOT NULL) AND (execution_attempt IS NOT NULL) AND (((execution_state IS NOT NULL) AND (relay_target_agent_id IS NULL) AND (relay_intent IS NULL) AND (relay_hop IS NULL) AND (team_action IS NULL)) OR ((execution_state IS NULL) AND (relay_target_agent_id IS NOT NULL) AND (relay_target_agent_id <> sender_agent_id) AND (relay_intent IS NOT NULL) AND (relay_hop IS NOT NULL) AND (team_action IS NULL)) OR ((execution_state IS NULL) AND (relay_target_agent_id IS NULL) AND (relay_intent IS NULL) AND (relay_hop IS NULL) AND (team_action IS NOT NULL)))))),
    CONSTRAINT room_message_legacy_sender CHECK ((((legacy_source IS NULL) AND (sender_user_id IS NOT NULL)) OR ((legacy_source IS NOT NULL) AND (sender_type = 'human'::text) AND (sender_agent_id IS NULL) AND (execution_job_id IS NULL) AND (execution_attempt IS NULL) AND (execution_state IS NULL) AND (relay_target_agent_id IS NULL) AND (relay_intent IS NULL) AND (relay_hop IS NULL) AND (team_action IS NULL)))),
    CONSTRAINT team_room_messages_announcement_text_check CHECK (((length(announcement_text) >= 1) AND (length(announcement_text) <= 2000))),
    CONSTRAINT team_room_messages_attachments_check CHECK (
CASE
    WHEN (jsonb_typeof(attachments) = 'array'::text) THEN ((jsonb_array_length(attachments) <= 10) AND ((attachments = '[]'::jsonb) OR ((sender_type = 'human'::text) AND (legacy_source IS NULL))))
    ELSE false
END),
    CONSTRAINT team_room_messages_body_check CHECK ((((octet_length(body) >= 1) AND (octet_length(body) <= 65536)) OR ((body = ''::text) AND ((attachments <> '[]'::jsonb) OR COALESCE(((legacy_source IS NOT NULL) AND (jsonb_typeof((legacy_source -> 'attachmentFiles'::text)) = 'array'::text) AND ((jsonb_array_length((legacy_source -> 'attachmentFiles'::text)) >= 1) AND (jsonb_array_length((legacy_source -> 'attachmentFiles'::text)) <= 10))), false))))),
    CONSTRAINT team_room_messages_check CHECK ((((announcement_text IS NULL) AND (NOT announcement_notify)) OR ((announcement_text IS NOT NULL) AND (sender_type = 'human'::text) AND (NOT background_quiet)))),
    CONSTRAINT team_room_messages_execution_state_check CHECK ((execution_state = ANY (ARRAY['completed'::text, 'failed'::text, 'cancelled'::text]))),
    CONSTRAINT team_room_messages_legacy_source_check CHECK (((legacy_source IS NULL) OR ((jsonb_typeof(legacy_source) = 'object'::text) AND (octet_length((legacy_source)::text) <= 1048576)))),
    CONSTRAINT team_room_messages_mention_entities_check CHECK ((jsonb_typeof(mention_entities) = 'array'::text)),
    CONSTRAINT team_room_messages_payload_hash_check CHECK ((payload_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT team_room_messages_relay_hop_check CHECK (((relay_hop >= 1) AND (relay_hop <= 8))),
    CONSTRAINT team_room_messages_relay_intent_check CHECK ((relay_intent = ANY (ARRAY['request'::text, 'result'::text, 'fyi'::text]))),
    CONSTRAINT team_room_messages_sender_type_check CHECK ((sender_type = ANY (ARRAY['human'::text, 'agent'::text]))),
    CONSTRAINT team_room_messages_sequence_check CHECK ((sequence > 0)),
    CONSTRAINT team_room_messages_team_action_check CHECK ((team_action = ANY (ARRAY['create'::text, 'invite'::text, 'remove'::text, 'update_team'::text, 'update_member'::text])))
);

ALTER TABLE ONLY public.team_room_messages FORCE ROW LEVEL SECURITY;


CREATE TABLE public.team_room_pins (
    organization_id text NOT NULL,
    room_id text NOT NULL,
    message_id text NOT NULL,
    pinned_by_user_id integer NOT NULL,
    pinned_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL
);

ALTER TABLE ONLY public.team_room_pins FORCE ROW LEVEL SECURITY;


CREATE TABLE public.team_room_read_cursors (
    organization_id text NOT NULL,
    room_id text NOT NULL,
    user_id integer NOT NULL,
    last_read_sequence integer DEFAULT 0 NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT team_room_read_cursors_last_read_sequence_check CHECK ((last_read_sequence >= 0))
);

ALTER TABLE ONLY public.team_room_read_cursors FORCE ROW LEVEL SECURITY;


CREATE TABLE public.team_rooms (
    id text NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    workspace_visibility text DEFAULT 'members'::text NOT NULL,
    name text NOT NULL,
    description text DEFAULT ''::text NOT NULL,
    conversation_kind text NOT NULL,
    created_by_user_id integer NOT NULL,
    steward_agent_id text,
    version integer DEFAULT 1 NOT NULL,
    last_sequence integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    announcement text,
    announced_by_user_id integer,
    announced_at timestamp with time zone,
    archive_deleted_at timestamp with time zone,
    CONSTRAINT team_rooms_announcement_check CHECK (((length(announcement) >= 1) AND (length(announcement) <= 2000))),
    CONSTRAINT team_rooms_check CHECK ((((announcement IS NULL) AND (announced_by_user_id IS NULL) AND (announced_at IS NULL)) OR ((announcement IS NOT NULL) AND (announced_by_user_id IS NOT NULL) AND (announced_at IS NOT NULL)))),
    CONSTRAINT team_rooms_conversation_kind_check CHECK ((conversation_kind = ANY (ARRAY['collaboration'::text, 'agent_team'::text]))),
    CONSTRAINT team_rooms_last_sequence_check CHECK ((last_sequence >= 0)),
    CONSTRAINT team_rooms_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 120))),
    CONSTRAINT team_rooms_version_check CHECK ((version > 0)),
    CONSTRAINT team_rooms_workspace_visibility_check CHECK ((workspace_visibility = 'members'::text))
);

ALTER TABLE ONLY public.team_rooms FORCE ROW LEVEL SECURITY;


CREATE TABLE public.users (
    id integer NOT NULL,
    public_id text NOT NULL,
    username text NOT NULL,
    email text,
    role text DEFAULT 'user'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    password_hash text NOT NULL,
    avatar_data_url text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    token_version integer DEFAULT 0 NOT NULL,
    default_organization_id text,
    CONSTRAINT users_token_version_check CHECK ((token_version >= 0))
);


ALTER TABLE public.users ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY (
    SEQUENCE NAME public.users_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


CREATE TABLE public.work_assistant_delegations (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    workspace_id text NOT NULL,
    source_user_id integer NOT NULL,
    workflow_id text NOT NULL,
    work_item_id text NOT NULL,
    node_id text NOT NULL,
    node_version integer NOT NULL,
    room_id text NOT NULL,
    membership_version integer NOT NULL,
    agent_id text NOT NULL,
    session_id text,
    request_id text NOT NULL,
    input_snapshot jsonb NOT NULL,
    input_digest text NOT NULL,
    submitted_at timestamp with time zone,
    delivery_digest text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    target_team_id text,
    CONSTRAINT delegation_target CHECK (((session_id IS NULL) <> (target_team_id IS NULL))),
    CONSTRAINT work_assistant_delegations_check CHECK (((submitted_at IS NULL) = (delivery_digest IS NULL))),
    CONSTRAINT work_assistant_delegations_delivery_digest_check CHECK ((delivery_digest ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT work_assistant_delegations_input_digest_check CHECK ((input_digest ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT work_assistant_delegations_input_snapshot_check CHECK ((jsonb_typeof(input_snapshot) = 'object'::text)),
    CONSTRAINT work_assistant_delegations_membership_version_check CHECK ((membership_version > 0)),
    CONSTRAINT work_assistant_delegations_node_version_check CHECK ((node_version > 0))
);

ALTER TABLE ONLY public.work_assistant_delegations FORCE ROW LEVEL SECURITY;


CREATE TABLE public.work_change_set_files (
    id text NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    workflow_id text NOT NULL,
    change_set_id text NOT NULL,
    ordinal integer NOT NULL,
    target_path text NOT NULL,
    delivery_file_id text,
    base_ref text,
    base_sha256 text,
    base_size integer,
    CONSTRAINT work_change_set_files_check CHECK ((((base_ref IS NULL) AND (base_sha256 IS NULL) AND (base_size IS NULL)) OR ((base_ref IS NOT NULL) AND (base_sha256 IS NOT NULL) AND (base_size IS NOT NULL) AND (base_ref ~ '^work-changeset/[a-f0-9]{24,64}[.]bin$'::text) AND (base_sha256 ~ '^[a-f0-9]{64}$'::text) AND ((base_size >= 0) AND (base_size <= 20971520))))),
    CONSTRAINT work_change_set_files_check1 CHECK (((delivery_file_id IS NOT NULL) OR (base_ref IS NOT NULL))),
    CONSTRAINT work_change_set_files_ordinal_check CHECK (((ordinal >= 0) AND (ordinal <= 99))),
    CONSTRAINT work_change_set_files_target_path_check CHECK (((length(target_path) >= 1) AND (length(target_path) <= 512)))
);

ALTER TABLE ONLY public.work_change_set_files FORCE ROW LEVEL SECURITY;


CREATE TABLE public.work_change_sets (
    id text NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    workflow_id text NOT NULL,
    user_id integer NOT NULL,
    request_id text NOT NULL,
    payload_hash text NOT NULL,
    summary text NOT NULL,
    status text DEFAULT 'collecting'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    reviewed_by integer,
    reviewed_at timestamp with time zone,
    review_reason text,
    rolled_back_by integer,
    rolled_back_at timestamp with time zone,
    rollback_reason text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT work_change_sets_payload_hash_check CHECK ((payload_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT work_change_sets_review_reason_check CHECK (((review_reason IS NULL) OR (length(review_reason) <= 4000))),
    CONSTRAINT work_change_sets_rollback_reason_check CHECK (((rollback_reason IS NULL) OR ((length(rollback_reason) >= 1) AND (length(rollback_reason) <= 4000)))),
    CONSTRAINT work_change_sets_status_check CHECK ((status = ANY (ARRAY['collecting'::text, 'pending_review'::text, 'rejected'::text, 'applying'::text, 'merged'::text, 'rolling_back'::text, 'rolled_back'::text]))),
    CONSTRAINT work_change_sets_summary_check CHECK ((length(summary) <= 4000)),
    CONSTRAINT work_change_sets_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.work_change_sets FORCE ROW LEVEL SECURITY;


CREATE TABLE public.work_discussion_messages (
    id text NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    workflow_id text NOT NULL,
    sequence integer NOT NULL,
    sender_user_id integer NOT NULL,
    request_id text NOT NULL,
    payload_hash text NOT NULL,
    body text NOT NULL,
    thread_key text DEFAULT 'general'::text NOT NULL,
    reply_to_message_id text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT work_discussion_messages_body_check CHECK (((length(btrim(body)) >= 1) AND (length(btrim(body)) <= 2000))),
    CONSTRAINT work_discussion_messages_payload_hash_check CHECK ((payload_hash ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT work_discussion_messages_sequence_check CHECK ((sequence > 0)),
    CONSTRAINT work_discussion_messages_thread_key_check CHECK (((length(btrim(thread_key)) >= 1) AND (length(btrim(thread_key)) <= 100)))
);

ALTER TABLE ONLY public.work_discussion_messages FORCE ROW LEVEL SECURITY;


CREATE TABLE public.work_discussion_read_cursors (
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    workflow_id text NOT NULL,
    user_id integer NOT NULL,
    last_read_sequence integer NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT work_discussion_read_cursors_last_read_sequence_check CHECK ((last_read_sequence >= 0))
);

ALTER TABLE ONLY public.work_discussion_read_cursors FORCE ROW LEVEL SECURITY;


CREATE TABLE public.work_items (
    id text NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    user_id integer NOT NULL,
    workflow_id text NOT NULL,
    archived_at timestamp with time zone,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT work_items_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.work_items FORCE ROW LEVEL SECURITY;


CREATE TABLE public.workflow_delivery_files (
    id text NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    workflow_id text NOT NULL,
    node_id text NOT NULL,
    node_version integer NOT NULL,
    user_id integer NOT NULL,
    ordinal integer NOT NULL,
    name text NOT NULL,
    blob_ref text NOT NULL,
    sha256 text NOT NULL,
    size integer NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    source_job_id text,
    CONSTRAINT workflow_delivery_files_blob_ref_check CHECK ((blob_ref ~ '^work-delivery/[a-f0-9]{24,64}[.]bin$'::text)),
    CONSTRAINT workflow_delivery_files_name_check CHECK (((length(name) >= 1) AND (length(name) <= 512))),
    CONSTRAINT workflow_delivery_files_node_version_check CHECK ((node_version > 0)),
    CONSTRAINT workflow_delivery_files_ordinal_check CHECK (((ordinal >= 0) AND (ordinal <= 99))),
    CONSTRAINT workflow_delivery_files_sha256_check CHECK ((sha256 ~ '^[a-f0-9]{64}$'::text)),
    CONSTRAINT workflow_delivery_files_size_check CHECK (((size >= 0) AND (size <= 20971520)))
);

ALTER TABLE ONLY public.workflow_delivery_files FORCE ROW LEVEL SECURITY;


CREATE TABLE public.workflow_events (
    id text NOT NULL,
    sequence bigint NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    workflow_id text NOT NULL,
    actor_user_id integer NOT NULL,
    kind text NOT NULL,
    node_id text,
    payload jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);

ALTER TABLE ONLY public.workflow_events FORCE ROW LEVEL SECURITY;


ALTER TABLE public.workflow_events ALTER COLUMN sequence ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.workflow_events_sequence_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


CREATE TABLE public.workflow_loop_turns (
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    workflow_id text NOT NULL,
    entry_station_id text NOT NULL,
    iteration integer NOT NULL,
    source_node_id text NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT workflow_loop_turns_iteration_check CHECK (((iteration >= 2) AND (iteration <= 100)))
);

ALTER TABLE ONLY public.workflow_loop_turns FORCE ROW LEVEL SECURITY;


CREATE TABLE public.workflow_nodes (
    id text NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    workflow_id text NOT NULL,
    station_id text NOT NULL,
    round integer NOT NULL,
    user_id integer NOT NULL,
    assignee_user_id integer,
    state text NOT NULL,
    job_id text,
    result text DEFAULT ''::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    wait_until timestamp with time zone,
    form_data jsonb DEFAULT '{}'::jsonb NOT NULL,
    chosen_to text,
    iteration integer DEFAULT 1 NOT NULL,
    attempt integer DEFAULT 1 NOT NULL,
    loop_entry text,
    deadline_at timestamp with time zone,
    retry_at timestamp with time zone,
    retry_of_node_id text,
    failure_kind text,
    failure_code text,
    input_file_ids text[],
    failure_routed boolean DEFAULT false NOT NULL,
    CONSTRAINT workflow_node_failure_route_check CHECK (((NOT failure_routed) OR ((state = 'failed'::text) AND (failure_kind IS NOT NULL) AND (failure_kind = ANY (ARRAY['failure'::text, 'timeout'::text]))))),
    CONSTRAINT workflow_nodes_attempt_check CHECK (((attempt >= 1) AND (attempt <= 10))),
    CONSTRAINT workflow_nodes_check CHECK ((round = (((iteration - 1) * 10) + attempt))),
    CONSTRAINT workflow_nodes_check1 CHECK (((iteration = 1) OR (loop_entry IS NOT NULL))),
    CONSTRAINT workflow_nodes_chosen_to_check CHECK (((chosen_to IS NULL) OR ((length(chosen_to) >= 1) AND (length(chosen_to) <= 80)))),
    CONSTRAINT workflow_nodes_failure_code_check CHECK (((length(failure_code) >= 1) AND (length(failure_code) <= 80))),
    CONSTRAINT workflow_nodes_failure_kind_check CHECK ((failure_kind = ANY (ARRAY['failure'::text, 'timeout'::text, 'stopped'::text]))),
    CONSTRAINT workflow_nodes_form_data_check CHECK (((jsonb_typeof(form_data) = 'object'::text) AND (octet_length((form_data)::text) <= 65536))),
    CONSTRAINT workflow_nodes_iteration_check CHECK (((iteration >= 1) AND (iteration <= 100))),
    CONSTRAINT workflow_nodes_state_check CHECK ((state = ANY (ARRAY['waiting'::text, 'ready'::text, 'running'::text, 'completed'::text, 'rejected'::text, 'failed'::text, 'cancelled'::text, 'skipped'::text]))),
    CONSTRAINT workflow_nodes_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.workflow_nodes FORCE ROW LEVEL SECURITY;


CREATE TABLE public.workflow_reviews (
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    workflow_id text NOT NULL,
    node_id text NOT NULL,
    reviewer_user_id integer NOT NULL,
    reviewer_name text NOT NULL,
    node_version integer NOT NULL,
    decision text NOT NULL,
    message text NOT NULL,
    form_data jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT workflow_reviews_decision_check CHECK ((decision = ANY (ARRAY['approved'::text, 'rejected'::text]))),
    CONSTRAINT workflow_reviews_form_data_check CHECK (((jsonb_typeof(form_data) = 'object'::text) AND (octet_length((form_data)::text) <= 65536))),
    CONSTRAINT workflow_reviews_message_check CHECK (((length(btrim(message)) >= 1) AND (length(btrim(message)) <= 16000))),
    CONSTRAINT workflow_reviews_node_version_check CHECK ((node_version > 0))
);

ALTER TABLE ONLY public.workflow_reviews FORCE ROW LEVEL SECURITY;


CREATE TABLE public.workflow_runs (
    id text NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    room_id text NOT NULL,
    user_id integer NOT NULL,
    membership_version integer NOT NULL,
    request_id text NOT NULL,
    payload_hash text NOT NULL,
    title text NOT NULL,
    description text NOT NULL,
    graph jsonb NOT NULL,
    authorizations jsonb NOT NULL,
    source_message_id text,
    state text DEFAULT 'running'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    blocked_reason text,
    next_check_at timestamp with time zone DEFAULT now() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    work_item_id text DEFAULT (gen_random_uuid())::text NOT NULL,
    work_source text DEFAULT 'process'::text NOT NULL,
    definition_id text,
    definition_version integer,
    CONSTRAINT workflow_runs_check CHECK (((definition_id IS NULL) = (definition_version IS NULL))),
    CONSTRAINT workflow_runs_check1 CHECK (((state <> 'open'::text) OR (definition_id IS NOT NULL))),
    CONSTRAINT workflow_runs_graph_check CHECK ((jsonb_typeof(graph) = 'object'::text)),
    CONSTRAINT workflow_runs_state_check CHECK ((state = ANY (ARRAY['open'::text, 'running'::text, 'paused'::text, 'done'::text, 'cancelled'::text]))),
    CONSTRAINT workflow_runs_title_check CHECK (((length(btrim(title)) >= 1) AND (length(btrim(title)) <= 160))),
    CONSTRAINT workflow_runs_version_check CHECK ((version > 0)),
    CONSTRAINT workflow_runs_work_source_check CHECK ((work_source = ANY (ARRAY['process'::text, 'self_created'::text])))
);

ALTER TABLE ONLY public.workflow_runs FORCE ROW LEVEL SECURITY;


CREATE TABLE public.workspace_members (
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    user_id integer NOT NULL,
    role text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    membership_version integer NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspace_members_membership_version_check CHECK ((membership_version > 0)),
    CONSTRAINT workspace_members_role_check CHECK ((role = ANY (ARRAY['owner'::text, 'manager'::text, 'member'::text, 'viewer'::text]))),
    CONSTRAINT workspace_members_status_check CHECK ((status = ANY (ARRAY['active'::text, 'removed'::text]))),
    CONSTRAINT workspace_members_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.workspace_members FORCE ROW LEVEL SECURITY;


CREATE TABLE public.workspace_memories (
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    content text NOT NULL,
    version integer NOT NULL,
    updated_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    CONSTRAINT workspace_memories_content_check CHECK ((octet_length(content) <= 524288)),
    CONSTRAINT workspace_memories_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.workspace_memories FORCE ROW LEVEL SECURITY;


CREATE TABLE public.workspace_memory_versions (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    organization_id text NOT NULL,
    workspace_id text NOT NULL,
    version integer NOT NULL,
    content text NOT NULL,
    source text NOT NULL,
    created_by_user_id integer,
    created_at timestamp with time zone DEFAULT clock_timestamp() NOT NULL,
    legacy_source jsonb,
    CONSTRAINT workspace_memory_versions_check CHECK (((created_by_user_id IS NOT NULL) OR (legacy_source IS NOT NULL))),
    CONSTRAINT workspace_memory_versions_content_check CHECK ((octet_length(content) <= 524288)),
    CONSTRAINT workspace_memory_versions_legacy_source_check CHECK (((legacy_source IS NULL) OR ((jsonb_typeof(legacy_source) = 'object'::text) AND (octet_length((legacy_source)::text) <= 16384)))),
    CONSTRAINT workspace_memory_versions_source_check CHECK (((octet_length(source) >= 1) AND (octet_length(source) <= 256))),
    CONSTRAINT workspace_memory_versions_version_check CHECK ((version > 0))
);

ALTER TABLE ONLY public.workspace_memory_versions FORCE ROW LEVEL SECURITY;


CREATE TABLE public.workspaces (
    id text NOT NULL,
    organization_id text NOT NULL,
    user_id integer NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    kind text DEFAULT 'project'::text NOT NULL,
    visibility text DEFAULT 'personal'::text NOT NULL,
    status text DEFAULT 'active'::text NOT NULL,
    version integer DEFAULT 1 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT workspaces_kind_check CHECK ((kind = 'project'::text)),
    CONSTRAINT workspaces_name_check CHECK (((length(btrim(name)) >= 1) AND (length(btrim(name)) <= 120))),
    CONSTRAINT workspaces_status_check CHECK ((status = ANY (ARRAY['active'::text, 'archived'::text]))),
    CONSTRAINT workspaces_version_check CHECK ((version > 0)),
    CONSTRAINT workspaces_visibility_check CHECK ((visibility = ANY (ARRAY['personal'::text, 'members'::text])))
);

ALTER TABLE ONLY public.workspaces FORCE ROW LEVEL SECURITY;


ALTER TABLE ONLY public.agent_catalog_bindings
    ADD CONSTRAINT agent_catalog_bindings_organization_id_workspace_id_agent_i_key UNIQUE (organization_id, workspace_id, agent_id, item_id);


ALTER TABLE ONLY public.agent_catalog_bindings
    ADD CONSTRAINT agent_catalog_bindings_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.agent_homes
    ADD CONSTRAINT agent_homes_pkey PRIMARY KEY (agent_id);


ALTER TABLE ONLY public.agent_memories
    ADD CONSTRAINT agent_memories_pkey PRIMARY KEY (agent_id);


ALTER TABLE ONLY public.memory_calls
    ADD CONSTRAINT agent_memory_calls_pkey PRIMARY KEY (job_id, attempt, call_id);


ALTER TABLE ONLY public.agent_memory_versions
    ADD CONSTRAINT agent_memory_versions_id_key UNIQUE (id);


ALTER TABLE ONLY public.agent_memory_versions
    ADD CONSTRAINT agent_memory_versions_pkey PRIMARY KEY (agent_id, version);


ALTER TABLE ONLY public.agent_model_bindings
    ADD CONSTRAINT agent_model_bindings_pkey PRIMARY KEY (agent_id);


ALTER TABLE ONLY public.agent_portable_skill_bindings
    ADD CONSTRAINT agent_portable_skill_bindings_organization_id_agent_id_item_key UNIQUE (organization_id, agent_id, item_id);


ALTER TABLE ONLY public.agent_portable_skill_bindings
    ADD CONSTRAINT agent_portable_skill_bindings_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.agent_routine_runs
    ADD CONSTRAINT agent_routine_runs_job_id_key UNIQUE (job_id);


ALTER TABLE ONLY public.agent_routine_runs
    ADD CONSTRAINT agent_routine_runs_pkey PRIMARY KEY (routine_id, trigger_key);


ALTER TABLE ONLY public.agent_routines
    ADD CONSTRAINT agent_routines_organization_id_user_id_id_key UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.agent_routines
    ADD CONSTRAINT agent_routines_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.agent_runtime_bindings
    ADD CONSTRAINT agent_runtime_bindings_pkey PRIMARY KEY (agent_id);


ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_organization_id UNIQUE (organization_id, id);


ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_organization_id_user_id_id_key UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_organization_id_workspace_id_key UNIQUE (organization_id, workspace_id);


ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.catalog_events
    ADD CONSTRAINT catalog_events_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.catalog_installs
    ADD CONSTRAINT catalog_installs_organization_id_workspace_id_item_id_key UNIQUE (organization_id, workspace_id, item_id);


ALTER TABLE ONLY public.catalog_installs
    ADD CONSTRAINT catalog_installs_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.catalog_items
    ADD CONSTRAINT catalog_items_organization_id_id_key UNIQUE (organization_id, id);


ALTER TABLE ONLY public.catalog_items
    ADD CONSTRAINT catalog_items_organization_id_id_kind_key UNIQUE (organization_id, id, kind);


ALTER TABLE ONLY public.catalog_items
    ADD CONSTRAINT catalog_items_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.catalog_versions
    ADD CONSTRAINT catalog_versions_item_id_id_key UNIQUE (item_id, id);


ALTER TABLE ONLY public.catalog_versions
    ADD CONSTRAINT catalog_versions_item_id_version_key UNIQUE (item_id, version);


ALTER TABLE ONLY public.catalog_versions
    ADD CONSTRAINT catalog_versions_organization_id_item_id_id_key UNIQUE (organization_id, item_id, id);


ALTER TABLE ONLY public.catalog_versions
    ADD CONSTRAINT catalog_versions_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.device_file_payloads
    ADD CONSTRAINT device_file_payloads_pkey PRIMARY KEY (request_id, side);


ALTER TABLE ONLY public.device_file_payloads
    ADD CONSTRAINT device_file_payloads_ref_key UNIQUE (ref);


ALTER TABLE ONLY public.device_file_requests
    ADD CONSTRAINT device_file_request_owner UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.device_file_requests
    ADD CONSTRAINT device_file_requests_organization_id_user_id_request_id_key UNIQUE (organization_id, user_id, request_id);


ALTER TABLE ONLY public.device_file_requests
    ADD CONSTRAINT device_file_requests_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.device_workspace_grants
    ADD CONSTRAINT device_workspace_grants_agent_id_node_id_workspace_ref_key UNIQUE (agent_id, node_id, workspace_ref);


ALTER TABLE ONLY public.device_workspace_grants
    ADD CONSTRAINT device_workspace_grants_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.device_workspace_grants
    ADD CONSTRAINT device_workspace_owner_id UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT direct_inbox_message_id_key UNIQUE (message_id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT direct_inbox_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.direct_messages
    ADD CONSTRAINT direct_messages_organization_id_thread_id_id_key UNIQUE (organization_id, thread_id, id);


ALTER TABLE ONLY public.direct_messages
    ADD CONSTRAINT direct_messages_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.direct_messages
    ADD CONSTRAINT direct_messages_thread_id_sender_user_id_request_id_key UNIQUE (thread_id, sender_user_id, request_id);


ALTER TABLE ONLY public.direct_messages
    ADD CONSTRAINT direct_messages_thread_id_sequence_key UNIQUE (thread_id, sequence);


ALTER TABLE ONLY public.direct_read_cursors
    ADD CONSTRAINT direct_read_cursors_pkey PRIMARY KEY (thread_id, user_id);


ALTER TABLE ONLY public.direct_threads
    ADD CONSTRAINT direct_threads_organization_id_id_key UNIQUE (organization_id, id);


ALTER TABLE ONLY public.direct_threads
    ADD CONSTRAINT direct_threads_organization_id_low_user_id_high_user_id_key UNIQUE (organization_id, low_user_id, high_user_id);


ALTER TABLE ONLY public.direct_threads
    ADD CONSTRAINT direct_threads_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_approval_parent UNIQUE (organization_id, user_id, id, workspace_id, agent_id);


ALTER TABLE ONLY public.execution_approvals
    ADD CONSTRAINT execution_approvals_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.execution_attempts
    ADD CONSTRAINT execution_attempts_pkey PRIMARY KEY (job_id, attempt);


ALTER TABLE ONLY public.execution_devices
    ADD CONSTRAINT execution_devices_organization_id_user_id_device_id_key UNIQUE (organization_id, user_id, device_id);


ALTER TABLE ONLY public.execution_devices
    ADD CONSTRAINT execution_devices_organization_id_user_id_id_key UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.execution_devices
    ADD CONSTRAINT execution_devices_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.execution_dispatch
    ADD CONSTRAINT execution_dispatch_pkey PRIMARY KEY (job_id);


ALTER TABLE ONLY public.execution_environment_bindings
    ADD CONSTRAINT execution_environment_bindings_pkey PRIMARY KEY (job_id, attempt, purpose);


ALTER TABLE ONLY public.execution_environments
    ADD CONSTRAINT execution_environments_job_id_attempt_purpose_key UNIQUE (job_id, attempt, purpose);


ALTER TABLE ONLY public.execution_environments
    ADD CONSTRAINT execution_environments_organization_id_id_key UNIQUE (organization_id, id);


ALTER TABLE ONLY public.execution_environments
    ADD CONSTRAINT execution_environments_organization_id_workspace_id_id_key UNIQUE (organization_id, workspace_id, id);


ALTER TABLE ONLY public.execution_environments
    ADD CONSTRAINT execution_environments_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.execution_grants
    ADD CONSTRAINT execution_grants_pkey PRIMARY KEY (job_id, attempt);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_jobs_organization_id_user_id_id_key UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_jobs_organization_id_user_id_request_id_key UNIQUE (organization_id, user_id, request_id);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_jobs_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.execution_model_requests
    ADD CONSTRAINT execution_model_requests_pkey PRIMARY KEY (organization_id, user_id, job_id, attempt, seq);


ALTER TABLE ONLY public.execution_policies
    ADD CONSTRAINT execution_policies_pkey PRIMARY KEY (organization_id, workspace_key);


ALTER TABLE ONLY public.execution_progress
    ADD CONSTRAINT execution_progress_pkey PRIMARY KEY (job_id, attempt);


ALTER TABLE ONLY public.execution_review_acknowledgements
    ADD CONSTRAINT execution_review_acknowledgements_pkey PRIMARY KEY (job_id, attempt);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_room_output_identity UNIQUE (organization_id, room_id, id, agent_id);


ALTER TABLE ONLY public.execution_schedule_calls
    ADD CONSTRAINT execution_schedule_calls_pkey PRIMARY KEY (job_id, attempt, call_id);


ALTER TABLE ONLY public.execution_schedule_checks
    ADD CONSTRAINT execution_schedule_checks_pkey PRIMARY KEY (job_id, attempt);


ALTER TABLE ONLY public.execution_schedule_runs
    ADD CONSTRAINT execution_schedule_runs_job_id_key UNIQUE (job_id);


ALTER TABLE ONLY public.execution_schedule_runs
    ADD CONSTRAINT execution_schedule_runs_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.execution_schedule_runs
    ADD CONSTRAINT execution_schedule_runs_schedule_id_scheduled_at_key UNIQUE (schedule_id, scheduled_at);


ALTER TABLE ONLY public.execution_schedules
    ADD CONSTRAINT execution_schedules_organization_id_user_id_id_key UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.execution_schedules
    ADD CONSTRAINT execution_schedules_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.execution_steering
    ADD CONSTRAINT execution_steering_job_id_ordinal_key UNIQUE (job_id, ordinal);


ALTER TABLE ONLY public.execution_steering
    ADD CONSTRAINT execution_steering_pkey PRIMARY KEY (job_id, request_id);


ALTER TABLE ONLY public.execution_tool_calls
    ADD CONSTRAINT execution_tool_calls_pkey PRIMARY KEY (job_id, attempt, id);


ALTER TABLE ONLY public.execution_tool_grants
    ADD CONSTRAINT execution_tool_grants_pkey PRIMARY KEY (job_id, attempt);


ALTER TABLE ONLY public.execution_working_copies
    ADD CONSTRAINT execution_working_copies_organization_id_user_id_job_id_att_key UNIQUE (organization_id, user_id, job_id, attempt);


ALTER TABLE ONLY public.execution_working_copies
    ADD CONSTRAINT execution_working_copies_pkey PRIMARY KEY (job_id, attempt);


ALTER TABLE ONLY public.execution_working_copy_files
    ADD CONSTRAINT execution_working_copy_files_job_id_attempt_ordinal_key UNIQUE (job_id, attempt, ordinal);


ALTER TABLE ONLY public.execution_working_copy_files
    ADD CONSTRAINT execution_working_copy_files_pkey PRIMARY KEY (job_id, attempt, path);


ALTER TABLE ONLY public.execution_workspace_fences
    ADD CONSTRAINT execution_workspace_fences_pkey PRIMARY KEY (environment_id, resource_key);


ALTER TABLE ONLY public.hub_event_clocks
    ADD CONSTRAINT hub_event_clocks_pkey PRIMARY KEY (organization_id);


ALTER TABLE ONLY public.hub_event_outbox
    ADD CONSTRAINT hub_event_outbox_organization_id_sequence_key UNIQUE (organization_id, sequence);


ALTER TABLE ONLY public.hub_event_outbox
    ADD CONSTRAINT hub_event_outbox_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.knowledge_bases
    ADD CONSTRAINT knowledge_bases_organization_id_id_key UNIQUE (organization_id, id);


ALTER TABLE ONLY public.knowledge_bases
    ADD CONSTRAINT knowledge_bases_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.knowledge_documents
    ADD CONSTRAINT knowledge_documents_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.legacy_account_receipts
    ADD CONSTRAINT legacy_account_receipts_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.legacy_agent_memories
    ADD CONSTRAINT legacy_agent_memories_organization_id_user_id_agent_id_key UNIQUE (organization_id, user_id, agent_id);


ALTER TABLE ONLY public.legacy_agent_memories
    ADD CONSTRAINT legacy_agent_memories_pkey PRIMARY KEY (agent_id);


ALTER TABLE ONLY public.legacy_agent_memory_versions
    ADD CONSTRAINT legacy_agent_memory_versions_agent_id_version_key UNIQUE (agent_id, version);


ALTER TABLE ONLY public.legacy_agent_memory_versions
    ADD CONSTRAINT legacy_agent_memory_versions_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.legacy_artifacts
    ADD CONSTRAINT legacy_artifacts_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.legacy_blob_records
    ADD CONSTRAINT legacy_blob_records_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.legacy_context_messages
    ADD CONSTRAINT legacy_context_messages_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.legacy_context_messages
    ADD CONSTRAINT legacy_context_messages_run_id_sequence_key UNIQUE (run_id, sequence);


ALTER TABLE ONLY public.legacy_context_runs
    ADD CONSTRAINT legacy_context_runs_organization_id_id_key UNIQUE (organization_id, id);


ALTER TABLE ONLY public.legacy_context_runs
    ADD CONSTRAINT legacy_context_runs_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.legacy_context_runs
    ADD CONSTRAINT legacy_context_runs_session_id_sequence_key UNIQUE (session_id, sequence);


ALTER TABLE ONLY public.legacy_context_sessions
    ADD CONSTRAINT legacy_context_sessions_organization_id_id_key UNIQUE (organization_id, id);


ALTER TABLE ONLY public.legacy_context_sessions
    ADD CONSTRAINT legacy_context_sessions_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.legacy_security_history
    ADD CONSTRAINT legacy_security_history_pkey PRIMARY KEY (source_table, source_id);


ALTER TABLE ONLY public.legacy_state_history
    ADD CONSTRAINT legacy_state_history_pkey PRIMARY KEY (source_table, source_id);


ALTER TABLE ONLY public.legacy_work_readers
    ADD CONSTRAINT legacy_work_readers_pkey PRIMARY KEY (source_table, source_id, user_id);


ALTER TABLE ONLY public.legacy_work_records
    ADD CONSTRAINT legacy_work_records_organization_id_source_table_source_id_key UNIQUE (organization_id, source_table, source_id);


ALTER TABLE ONLY public.legacy_work_records
    ADD CONSTRAINT legacy_work_records_pkey PRIMARY KEY (source_table, source_id);


ALTER TABLE ONLY public.llm_providers
    ADD CONSTRAINT llm_providers_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.memberships
    ADD CONSTRAINT memberships_organization_id_user_id_key UNIQUE (organization_id, user_id);


ALTER TABLE ONLY public.memberships
    ADD CONSTRAINT memberships_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_run_id_sequence_key UNIQUE (run_id, sequence);


ALTER TABLE ONLY public.mobile_device_presence
    ADD CONSTRAINT mobile_device_presence_pkey PRIMARY KEY (organization_id, user_id, device_id);


ALTER TABLE ONLY public.model_usage
    ADD CONSTRAINT model_usage_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.native_runtime_configurations
    ADD CONSTRAINT native_runtime_configurations_pkey PRIMARY KEY (organization_id, user_id, target_hash);


ALTER TABLE ONLY public.native_runtime_connections
    ADD CONSTRAINT native_runtime_connections_organization_id_user_id_id_key UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.native_runtime_connections
    ADD CONSTRAINT native_runtime_connections_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.native_runtime_tasks
    ADD CONSTRAINT native_runtime_tasks_organization_id_user_id_request_id_key UNIQUE (organization_id, user_id, request_id);


ALTER TABLE ONLY public.native_runtime_tasks
    ADD CONSTRAINT native_runtime_tasks_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT notification_inbox_change_set_id_change_set_kind_user_id_key UNIQUE (change_set_id, change_set_kind, user_id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT notification_inbox_discussion_message_id_user_id_key UNIQUE (discussion_message_id, user_id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT notification_inbox_room_message_id_user_id_key UNIQUE (room_message_id, user_id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT notification_inbox_task_node_id_user_id_key UNIQUE (task_node_id, user_id);


ALTER TABLE ONLY public.official_model_models
    ADD CONSTRAINT official_model_models_pkey PRIMARY KEY (organization_id, provider_id, model);


ALTER TABLE ONLY public.official_model_settings
    ADD CONSTRAINT official_model_settings_pkey PRIMARY KEY (organization_id);


ALTER TABLE ONLY public.official_template_installs
    ADD CONSTRAINT official_template_installs_pkey PRIMARY KEY (organization_id, user_id, template_id);


ALTER TABLE ONLY public.organization_invitations
    ADD CONSTRAINT organization_invitations_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.organization_invitations
    ADD CONSTRAINT organization_invitations_token_hash_key UNIQUE (token_hash);


ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.organizations
    ADD CONSTRAINT organizations_slug_key UNIQUE (slug);


ALTER TABLE ONLY public.pipeline_definition_events
    ADD CONSTRAINT pipeline_definition_events_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.pipeline_definition_events
    ADD CONSTRAINT pipeline_definition_events_sequence_key UNIQUE (sequence);


ALTER TABLE ONLY public.pipeline_definition_versions
    ADD CONSTRAINT pipeline_definition_versions_organization_id_user_id_defini_key UNIQUE (organization_id, user_id, definition_id, version);


ALTER TABLE ONLY public.pipeline_definition_versions
    ADD CONSTRAINT pipeline_definition_versions_pkey PRIMARY KEY (definition_id, version);


ALTER TABLE ONLY public.pipeline_definitions
    ADD CONSTRAINT pipeline_definitions_organization_id_user_id_id_key UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.pipeline_definitions
    ADD CONSTRAINT pipeline_definitions_organization_id_user_id_request_id_key UNIQUE (organization_id, user_id, request_id);


ALTER TABLE ONLY public.pipeline_definitions
    ADD CONSTRAINT pipeline_definitions_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.retired_agents
    ADD CONSTRAINT retired_agents_pkey PRIMARY KEY (agent_id);


ALTER TABLE ONLY public.room_agent_memories
    ADD CONSTRAINT room_agent_memories_pkey PRIMARY KEY (organization_id, room_id, agent_id);


ALTER TABLE ONLY public.room_agent_memory_versions
    ADD CONSTRAINT room_agent_memory_versions_grant_id_key UNIQUE (grant_id);


ALTER TABLE ONLY public.room_agent_memory_versions
    ADD CONSTRAINT room_agent_memory_versions_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.room_agent_skill_versions
    ADD CONSTRAINT room_agent_skill_versions_member_grant_id_key UNIQUE (member_grant_id);


ALTER TABLE ONLY public.room_agent_skill_versions
    ADD CONSTRAINT room_agent_skill_versions_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.room_agent_skills
    ADD CONSTRAINT room_agent_skills_pkey PRIMARY KEY (organization_id, room_id, agent_id, item_id);


ALTER TABLE ONLY public.room_execution_settings
    ADD CONSTRAINT room_execution_settings_consent_id_key UNIQUE (consent_id);


ALTER TABLE ONLY public.room_execution_settings
    ADD CONSTRAINT room_execution_settings_pkey PRIMARY KEY (organization_id, room_id, agent_id);


ALTER TABLE ONLY public.room_relay_calls
    ADD CONSTRAINT room_relay_calls_child_job_id_key UNIQUE (child_job_id);


ALTER TABLE ONLY public.room_relay_calls
    ADD CONSTRAINT room_relay_calls_message_id_key UNIQUE (message_id);


ALTER TABLE ONLY public.room_relay_calls
    ADD CONSTRAINT room_relay_calls_pkey PRIMARY KEY (source_job_id, source_attempt, tool_call_id);


ALTER TABLE ONLY public.runs
    ADD CONSTRAINT run_execution_job UNIQUE (execution_job_id);


ALTER TABLE ONLY public.runs
    ADD CONSTRAINT runs_organization_id_user_id_id_key UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.runs
    ADD CONSTRAINT runs_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.runs
    ADD CONSTRAINT runs_session_id_request_id_key UNIQUE (session_id, request_id);


ALTER TABLE ONLY public.runs
    ADD CONSTRAINT runs_session_id_sequence_key UNIQUE (session_id, sequence);


ALTER TABLE ONLY public.runtime_alert_acknowledgements
    ADD CONSTRAINT runtime_alert_acknowledgements_pkey PRIMARY KEY (event_id);


ALTER TABLE ONLY public.runtime_audit_events
    ADD CONSTRAINT runtime_audit_events_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.runtime_external_events
    ADD CONSTRAINT runtime_external_events_event_id_key UNIQUE (event_id);


ALTER TABLE ONLY public.runtime_external_events
    ADD CONSTRAINT runtime_external_events_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.session_context_checkpoints
    ADD CONSTRAINT session_context_checkpoints_pkey PRIMARY KEY (session_id);


ALTER TABLE ONLY public.session_execution_settings
    ADD CONSTRAINT session_execution_settings_pkey PRIMARY KEY (session_id);


ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_agent_owner_unique UNIQUE (organization_id, user_id, agent_id, id);


ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_execution_target UNIQUE (organization_id, user_id, id, agent_id, workspace_id);


ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_organization_id_user_id_id_key UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.synbeat_legacy_imports
    ADD CONSTRAINT synbeat_legacy_imports_pkey PRIMARY KEY (fingerprint);


ALTER TABLE ONLY public.team_contacts
    ADD CONSTRAINT team_contacts_organization_id_owner_user_id_contact_user_id_key UNIQUE (organization_id, owner_user_id, contact_user_id);


ALTER TABLE ONLY public.team_contacts
    ADD CONSTRAINT team_contacts_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.team_management_calls
    ADD CONSTRAINT team_management_calls_message_id_key UNIQUE (message_id);


ALTER TABLE ONLY public.team_management_calls
    ADD CONSTRAINT team_management_calls_pkey PRIMARY KEY (job_id, attempt, call_id);


ALTER TABLE ONLY public.team_room_agents
    ADD CONSTRAINT team_room_agents_pkey PRIMARY KEY (organization_id, room_id, agent_id);


ALTER TABLE ONLY public.team_room_invitations
    ADD CONSTRAINT team_room_invitations_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.team_room_invitations
    ADD CONSTRAINT team_room_invitations_token_hash_key UNIQUE (token_hash);


ALTER TABLE ONLY public.team_room_memory_proposals
    ADD CONSTRAINT team_room_memory_proposals_organization_id_room_id_created__key UNIQUE (organization_id, room_id, created_by_user_id, request_id);


ALTER TABLE ONLY public.team_room_memory_proposals
    ADD CONSTRAINT team_room_memory_proposals_organization_id_room_id_id_key UNIQUE (organization_id, room_id, id);


ALTER TABLE ONLY public.team_room_memory_proposals
    ADD CONSTRAINT team_room_memory_proposals_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.team_room_messages
    ADD CONSTRAINT team_room_messages_organization_id_room_id_id_key UNIQUE (organization_id, room_id, id);


ALTER TABLE ONLY public.team_room_messages
    ADD CONSTRAINT team_room_messages_organization_id_room_id_sequence_key UNIQUE (organization_id, room_id, sequence);


ALTER TABLE ONLY public.team_room_messages
    ADD CONSTRAINT team_room_messages_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.team_room_pins
    ADD CONSTRAINT team_room_pins_pkey PRIMARY KEY (message_id);


ALTER TABLE ONLY public.team_room_read_cursors
    ADD CONSTRAINT team_room_read_cursors_pkey PRIMARY KEY (organization_id, room_id, user_id);


ALTER TABLE ONLY public.team_rooms
    ADD CONSTRAINT team_rooms_organization_id_id_key UNIQUE (organization_id, id);


ALTER TABLE ONLY public.team_rooms
    ADD CONSTRAINT team_rooms_organization_id_id_workspace_id_key UNIQUE (organization_id, id, workspace_id);


ALTER TABLE ONLY public.team_rooms
    ADD CONSTRAINT team_rooms_organization_id_workspace_id_key UNIQUE (organization_id, workspace_id);


ALTER TABLE ONLY public.team_rooms
    ADD CONSTRAINT team_rooms_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_email_key UNIQUE (email);


ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_public_id_key UNIQUE (public_id);


ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_username_key UNIQUE (username);


ALTER TABLE ONLY public.work_assistant_delegations
    ADD CONSTRAINT work_assistant_delegations_organization_id_user_id_request__key UNIQUE (organization_id, user_id, request_id);


ALTER TABLE ONLY public.work_assistant_delegations
    ADD CONSTRAINT work_assistant_delegations_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.work_assistant_delegations
    ADD CONSTRAINT work_assistant_delegations_session_id_key UNIQUE (session_id);


ALTER TABLE ONLY public.work_change_set_files
    ADD CONSTRAINT work_change_set_files_change_set_id_ordinal_key UNIQUE (change_set_id, ordinal);


ALTER TABLE ONLY public.work_change_set_files
    ADD CONSTRAINT work_change_set_files_change_set_id_target_path_key UNIQUE (change_set_id, target_path);


ALTER TABLE ONLY public.work_change_set_files
    ADD CONSTRAINT work_change_set_files_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.work_change_sets
    ADD CONSTRAINT work_change_sets_organization_id_id_key UNIQUE (organization_id, id);


ALTER TABLE ONLY public.work_change_sets
    ADD CONSTRAINT work_change_sets_organization_id_workspace_id_workflow_id_i_key UNIQUE (organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.work_change_sets
    ADD CONSTRAINT work_change_sets_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.work_change_sets
    ADD CONSTRAINT work_change_sets_workflow_id_user_id_request_id_key UNIQUE (workflow_id, user_id, request_id);


ALTER TABLE ONLY public.work_discussion_messages
    ADD CONSTRAINT work_discussion_messages_organization_id_id_key UNIQUE (organization_id, id);


ALTER TABLE ONLY public.work_discussion_messages
    ADD CONSTRAINT work_discussion_messages_organization_id_workspace_id_workf_key UNIQUE (organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.work_discussion_messages
    ADD CONSTRAINT work_discussion_messages_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.work_discussion_messages
    ADD CONSTRAINT work_discussion_messages_workflow_id_sender_user_id_request_key UNIQUE (workflow_id, sender_user_id, request_id);


ALTER TABLE ONLY public.work_discussion_messages
    ADD CONSTRAINT work_discussion_messages_workflow_id_sequence_key UNIQUE (workflow_id, sequence);


ALTER TABLE ONLY public.work_discussion_read_cursors
    ADD CONSTRAINT work_discussion_read_cursors_pkey PRIMARY KEY (workflow_id, user_id);


ALTER TABLE ONLY public.work_items
    ADD CONSTRAINT work_items_organization_id_workspace_id_user_id_workflow_id_key UNIQUE (organization_id, workspace_id, user_id, workflow_id, id);


ALTER TABLE ONLY public.work_items
    ADD CONSTRAINT work_items_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.work_items
    ADD CONSTRAINT work_items_workflow_id_key UNIQUE (workflow_id);


ALTER TABLE ONLY public.workflow_delivery_files
    ADD CONSTRAINT workflow_delivery_files_node_id_name_key UNIQUE (node_id, name);


ALTER TABLE ONLY public.workflow_delivery_files
    ADD CONSTRAINT workflow_delivery_files_node_id_ordinal_key UNIQUE (node_id, ordinal);


ALTER TABLE ONLY public.workflow_delivery_files
    ADD CONSTRAINT workflow_delivery_files_organization_id_workspace_id_workfl_key UNIQUE (organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.workflow_delivery_files
    ADD CONSTRAINT workflow_delivery_files_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.workflow_events
    ADD CONSTRAINT workflow_events_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.workflow_events
    ADD CONSTRAINT workflow_events_sequence_key UNIQUE (sequence);


ALTER TABLE ONLY public.workflow_loop_turns
    ADD CONSTRAINT workflow_loop_turns_pkey PRIMARY KEY (workflow_id, entry_station_id, iteration);


ALTER TABLE ONLY public.workflow_loop_turns
    ADD CONSTRAINT workflow_loop_turns_source_node_id_key UNIQUE (source_node_id);


ALTER TABLE ONLY public.workflow_nodes
    ADD CONSTRAINT workflow_nodes_job_id_key UNIQUE (job_id);


ALTER TABLE ONLY public.workflow_nodes
    ADD CONSTRAINT workflow_nodes_organization_id_id_key UNIQUE (organization_id, id);


ALTER TABLE ONLY public.workflow_nodes
    ADD CONSTRAINT workflow_nodes_organization_id_workspace_id_workflow_id_id_key UNIQUE (organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.workflow_nodes
    ADD CONSTRAINT workflow_nodes_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.workflow_nodes
    ADD CONSTRAINT workflow_nodes_workflow_id_station_id_round_key UNIQUE (workflow_id, station_id, round);


ALTER TABLE ONLY public.workflow_reviews
    ADD CONSTRAINT workflow_reviews_pkey PRIMARY KEY (node_id, reviewer_user_id);


ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_organization_id_user_id_id_key UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_organization_id_user_id_request_id_key UNIQUE (organization_id, user_id, request_id);


ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_organization_id_workspace_id_id_key UNIQUE (organization_id, workspace_id, id);


ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_organization_id_workspace_id_user_id_id_work__key UNIQUE (organization_id, workspace_id, user_id, id, work_item_id);


ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.workspace_members
    ADD CONSTRAINT workspace_members_pkey PRIMARY KEY (organization_id, workspace_id, user_id);


ALTER TABLE ONLY public.workspace_memories
    ADD CONSTRAINT workspace_memories_pkey PRIMARY KEY (workspace_id);


ALTER TABLE ONLY public.workspace_memory_versions
    ADD CONSTRAINT workspace_memory_versions_pkey PRIMARY KEY (id);


ALTER TABLE ONLY public.workspace_memory_versions
    ADD CONSTRAINT workspace_memory_versions_workspace_id_version_key UNIQUE (workspace_id, version);


ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_organization_id_id_key UNIQUE (organization_id, id);


ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_organization_id_id_visibility_key UNIQUE (organization_id, id, visibility);


ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_organization_id_slug_key UNIQUE (organization_id, slug);


ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_organization_id_user_id_id_key UNIQUE (organization_id, user_id, id);


ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_organization_id_user_id_id_visibility_key UNIQUE (organization_id, user_id, id, visibility);


ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_pkey PRIMARY KEY (id);


CREATE UNIQUE INDEX active_agent_names ON public.agents USING btree (organization_id, user_id, name) WHERE (deleted_at IS NULL);


CREATE INDEX agent_routine_cron ON public.agent_routines USING btree (next_run_at, id) WHERE (enabled AND (trigger_type = 'cron'::text));


CREATE INDEX agent_routine_event ON public.agent_routines USING btree (organization_id, user_id, agent_id) WHERE (enabled AND (trigger_type = 'event'::text));


CREATE INDEX agent_routine_group ON public.agent_routines USING btree (organization_id, user_id, agent_id, id);


CREATE INDEX agent_routine_pending ON public.agent_routine_runs USING btree (available_at, routine_id) WHERE (state = 'pending'::text);


CREATE INDEX agents_private_owner ON public.agents USING btree (organization_id, user_id, created_at DESC, id);


CREATE INDEX catalog_events_item ON public.catalog_events USING btree (organization_id, item_id, created_at DESC, id);


CREATE INDEX catalog_items_directory ON public.catalog_items USING btree (kind, scope, lifecycle_status, created_at DESC, id);


CREATE INDEX catalog_items_owner ON public.catalog_items USING btree (organization_id, owner_user_id, created_at DESC, id);


CREATE INDEX catalog_versions_history ON public.catalog_versions USING btree (item_id, created_at DESC, id);


CREATE INDEX device_cloud_tool_pending ON public.execution_jobs USING btree (organization_id, user_id, ((authorization_snapshot ->> 'deviceNodeId'::text)), updated_at) WHERE ((state = 'running'::text) AND ((authorization_snapshot ->> 'deviceMode'::text) = 'cloud_loop'::text));


CREATE INDEX device_file_active ON public.device_file_requests USING btree (organization_id, user_id, expires_at) WHERE (state = ANY (ARRAY['queued'::text, 'claimed'::text]));


CREATE INDEX device_file_payload_cleanup ON public.device_file_payloads USING btree (sweep_after);


CREATE INDEX device_file_poll ON public.device_file_requests USING btree (organization_id, user_id, node_id, created_at, id) WHERE (state = 'queued'::text);


CREATE INDEX device_grants_owner ON public.device_workspace_grants USING btree (organization_id, user_id, agent_id, id);


CREATE INDEX direct_inbox_owner ON public.notification_inbox USING btree (organization_id, user_id, id DESC) WHERE (dismissed_at IS NULL);


CREATE INDEX execution_actor ON public.execution_jobs USING btree (organization_id, user_id, created_at DESC, id);


CREATE INDEX execution_approvals_attempt ON public.execution_approvals USING btree (job_id, attempt, created_at, id);


CREATE INDEX execution_approvals_pending ON public.execution_approvals USING btree (organization_id, room_id, session_id, created_at, id) WHERE (status = 'pending'::text);


CREATE INDEX execution_environment_recovery ON public.execution_environments USING btree (provider_key, owner_expires_at, expires_at, id) WHERE (destroyed_at IS NULL);


CREATE INDEX execution_expired ON public.execution_jobs USING btree (lease_expires_at, id) WHERE (state = ANY (ARRAY['leased'::text, 'running'::text, 'cancel_requested'::text]));


CREATE INDEX execution_followups_source ON public.execution_schedules USING btree (source_job_id, name) WHERE (kind = 'followup'::text);


CREATE INDEX execution_model_requests_job_idx ON public.execution_model_requests USING btree (organization_id, job_id, attempt, seq);


CREATE INDEX execution_pending ON public.execution_jobs USING btree (organization_id, user_id, available_at, created_at, id) WHERE (state = ANY (ARRAY['queued'::text, 'retry_wait'::text]));


CREATE INDEX execution_policy_native_starts ON public.native_runtime_tasks USING btree (organization_id, policy_started_at DESC);


CREATE INDEX execution_policy_org_claims ON public.execution_attempts USING btree (organization_id, claimed_at DESC);


CREATE INDEX execution_private_tasks ON public.execution_jobs USING btree (organization_id, user_id, session_id, created_at DESC, id DESC) WHERE (session_id IS NOT NULL);


CREATE INDEX execution_private_workspace ON public.execution_jobs USING btree (organization_id, user_id, workspace_id, id) WHERE (session_id IS NOT NULL);


CREATE INDEX execution_private_workspace_active ON public.execution_jobs USING btree (organization_id, workspace_id) WHERE ((session_id IS NOT NULL) AND (NOT (authorization_snapshot ? 'deviceNodeId'::text)) AND (state = ANY (ARRAY['leased'::text, 'running'::text, 'cancel_requested'::text])));


CREATE UNIQUE INDEX execution_room_manual_retry ON public.execution_jobs USING btree (retry_of) WHERE ((retry_of IS NOT NULL) AND (room_id IS NOT NULL));


CREATE INDEX execution_room_tasks ON public.execution_jobs USING btree (organization_id, room_id, created_at DESC, id DESC) WHERE (room_id IS NOT NULL);


CREATE INDEX execution_schedule_history ON public.execution_schedule_runs USING btree (schedule_id, queued_at DESC, id);


CREATE INDEX execution_schedules_due ON public.execution_schedules USING btree (next_run_at, id) WHERE enabled;


CREATE UNIQUE INDEX execution_single_active ON public.execution_jobs USING btree (organization_id, concurrency_key) WHERE (state = ANY (ARRAY['leased'::text, 'running'::text, 'cancel_requested'::text]));


CREATE INDEX execution_tool_call_recovery ON public.execution_tool_calls USING btree (deadline_at, job_id, attempt) WHERE (state <> 'done'::text);


CREATE UNIQUE INDEX execution_tool_call_single_pending ON public.execution_tool_calls USING btree (job_id, attempt) WHERE (state <> 'done'::text);


CREATE INDEX execution_tool_review ON public.execution_tool_calls USING btree (job_id, attempt) WHERE (modifies AND ((state = 'dispatched'::text) OR ((result ->> 'status'::text) = 'uncertain'::text)));


CREATE INDEX execution_workspace_fence_active ON public.execution_workspace_fences USING btree (organization_id, resource_key, access) WHERE (released_at IS NULL);


CREATE INDEX hub_event_pending ON public.hub_event_outbox USING btree (organization_id, id) WHERE (sequence IS NULL);


CREATE INDEX knowledge_bases_owner ON public.knowledge_bases USING btree (organization_id, user_id, created_at DESC, id);


CREATE INDEX knowledge_documents_base ON public.knowledge_documents USING btree (organization_id, kb_id, created_at DESC, id);


CREATE INDEX legacy_context_sessions_page ON public.legacy_context_sessions USING btree (organization_id, created_at DESC, id);


CREATE INDEX legacy_work_run ON public.legacy_work_records USING btree (organization_id, run_id, source_table, source_id);


CREATE INDEX llm_providers_owner ON public.llm_providers USING btree (organization_id, user_id, created_at DESC, id);


CREATE INDEX llm_providers_shared ON public.llm_providers USING btree (organization_id, created_at DESC, id) WHERE (user_id IS NULL);


CREATE INDEX memberships_user_active ON public.memberships USING btree (user_id, organization_id) WHERE (status = 'active'::text);


CREATE INDEX model_usage_active_deadline ON public.model_usage USING btree (deadline_at, id) WHERE (status = 'active'::text);


CREATE INDEX model_usage_actor_time ON public.model_usage USING btree (user_id, created_at, id);


CREATE INDEX model_usage_draft_actor ON public.model_usage USING btree (organization_id, user_id, created_at) WHERE (purpose = 'workflow_draft'::text);


CREATE INDEX model_usage_funder_time ON public.model_usage USING btree (funding_organization_id, created_at, id) WHERE (funding = 'shared'::text);


CREATE INDEX model_usage_job ON public.model_usage USING btree (organization_id, user_id, job_id, attempt);


CREATE INDEX model_usage_legacy_run ON public.model_usage USING btree (user_id, organization_id, ((legacy_source ->> 'runId'::text))) WHERE (purpose = 'legacy'::text);


CREATE INDEX model_usage_official_active ON public.model_usage USING btree (funding_organization_id, user_id) WHERE (official_pool AND (status = 'active'::text));


CREATE INDEX model_usage_official_day ON public.model_usage USING btree (funding_organization_id, created_at, user_id) WHERE official_pool;


CREATE INDEX model_usage_org_time ON public.model_usage USING btree (organization_id, created_at, id);


CREATE UNIQUE INDEX native_connection_active ON public.native_runtime_connections USING btree (organization_id, user_id, node_id, harness_kind) WHERE (revoked_at IS NULL);


CREATE INDEX native_tasks_agent ON public.native_runtime_tasks USING btree (organization_id, user_id, agent_id) WHERE (state = ANY (ARRAY['queued'::text, 'running'::text, 'cancelling'::text, 'unknown'::text]));


CREATE INDEX native_tasks_expiry ON public.native_runtime_tasks USING btree (lease_until, deadline_at, id) WHERE (state = ANY (ARRAY['queued'::text, 'running'::text, 'cancelling'::text]));


CREATE INDEX native_tasks_poll ON public.native_runtime_tasks USING btree (organization_id, user_id, node_id, created_at, id) WHERE (state = ANY (ARRAY['queued'::text, 'running'::text, 'cancelling'::text]));


CREATE INDEX organization_invitations_org ON public.organization_invitations USING btree (organization_id, created_at DESC);


CREATE INDEX organization_invitations_recipient ON public.organization_invitations USING btree (username, expires_at) WHERE (status = 'pending'::text);


CREATE INDEX pipeline_definition_history ON public.pipeline_definition_events USING btree (definition_id, sequence);


CREATE INDEX pipeline_definitions_owner ON public.pipeline_definitions USING btree (organization_id, user_id, created_at DESC, id);


CREATE INDEX room_memory_proposals_recent ON public.team_room_memory_proposals USING btree (organization_id, room_id, created_at DESC, id);


CREATE UNIQUE INDEX room_message_execution_final ON public.team_room_messages USING btree (execution_job_id) WHERE ((relay_intent IS NULL) AND (team_action IS NULL));


CREATE UNIQUE INDEX room_message_sender_request ON public.team_room_messages USING btree (organization_id, room_id, sender_user_id, sender_type, request_id);


CREATE INDEX room_pins_room ON public.team_room_pins USING btree (organization_id, room_id, pinned_at DESC);


CREATE INDEX room_quiet_message_cursor ON public.team_room_messages USING btree (room_id, sequence) WHERE background_quiet;


CREATE INDEX room_relay_chain ON public.room_relay_calls USING btree (root_job_id);


CREATE INDEX runtime_audit_run_page ON public.runtime_audit_events USING btree (organization_id, run_id, id DESC);


CREATE INDEX runtime_audit_tenant_page ON public.runtime_audit_events USING btree (organization_id, id DESC);


CREATE INDEX runtime_delivery_due ON public.runtime_external_events USING btree (available_at, id) WHERE (status = ANY (ARRAY['pending'::text, 'failed'::text]));


CREATE INDEX runtime_delivery_expiry ON public.runtime_external_events USING btree (lease_until, id) WHERE (status = 'processing'::text);


CREATE INDEX runtime_delivery_tenant ON public.runtime_external_events USING btree (organization_id, created_at DESC, id);


CREATE INDEX session_execution_owner ON public.session_execution_settings USING btree (organization_id, user_id, agent_id);


CREATE INDEX sessions_agent_owner ON public.sessions USING btree (organization_id, user_id, agent_id, created_at DESC, id);


CREATE UNIQUE INDEX sessions_creation_request ON public.sessions USING btree (organization_id, user_id, request_id) WHERE (request_id IS NOT NULL);


CREATE INDEX sessions_workspace ON public.sessions USING btree (organization_id, user_id, workspace_id);


CREATE INDEX team_contacts_page ON public.team_contacts USING btree (organization_id, owner_user_id, id DESC);


CREATE INDEX team_room_invitation_list ON public.team_room_invitations USING btree (organization_id, room_id, created_at DESC, id);


CREATE INDEX team_work_jobs ON public.execution_jobs USING btree (work_delegation_id) WHERE (work_delegation_id IS NOT NULL);


CREATE UNIQUE INDEX work_change_set_paths ON public.work_change_set_files USING btree (change_set_id, lower(target_path));


CREATE UNIQUE INDEX work_change_set_writer ON public.work_change_sets USING btree (organization_id, workspace_id) WHERE (status = ANY (ARRAY['applying'::text, 'rolling_back'::text]));


CREATE INDEX work_change_sets_list ON public.work_change_sets USING btree (workflow_id, created_at DESC, id);


CREATE INDEX work_delegation_owner ON public.work_assistant_delegations USING btree (organization_id, user_id, work_item_id, created_at DESC, id);


CREATE INDEX work_discussion_threads ON public.work_discussion_messages USING btree (workflow_id, thread_key, sequence);


CREATE INDEX work_items_workspace ON public.work_items USING btree (workspace_id, created_at DESC, id) WHERE (archived_at IS NULL);


CREATE INDEX workflow_active_owner ON public.workflow_runs USING btree (organization_id, user_id) WHERE (state = ANY (ARRAY['open'::text, 'running'::text, 'paused'::text]));


CREATE INDEX workflow_definition ON public.workflow_runs USING btree (definition_id, created_at DESC, id) WHERE (definition_id IS NOT NULL);


CREATE INDEX workflow_delivery_by_run ON public.workflow_delivery_files USING btree (organization_id, workspace_id, workflow_id, node_id, ordinal);


CREATE INDEX workflow_due ON public.workflow_runs USING btree (next_check_at, id) WHERE (state = 'running'::text);


CREATE INDEX workflow_followups ON public.execution_schedules USING btree (workflow_id) WHERE (workflow_id IS NOT NULL);


CREATE INDEX workflow_history ON public.workflow_events USING btree (workflow_id, sequence);


CREATE INDEX workflow_node_assignee ON public.workflow_nodes USING btree (organization_id, assignee_user_id, created_at DESC, id) WHERE (assignee_user_id IS NOT NULL);


CREATE INDEX workflow_node_latest ON public.workflow_nodes USING btree (workflow_id, station_id, round DESC);


CREATE UNIQUE INDEX workflow_retry_once ON public.workflow_nodes USING btree (retry_of_node_id) WHERE (retry_of_node_id IS NOT NULL);


CREATE INDEX workflow_reviews_run ON public.workflow_reviews USING btree (workflow_id, node_id);


CREATE INDEX workflow_room ON public.workflow_runs USING btree (room_id, created_at DESC, id);


CREATE UNIQUE INDEX working_copy_paths ON public.execution_working_copy_files USING btree (job_id, attempt, lower(path));


CREATE INDEX workspace_members_user ON public.workspace_members USING btree (organization_id, user_id, workspace_id) WHERE (status = 'active'::text);


CREATE INDEX workspaces_private_owner ON public.workspaces USING btree (organization_id, user_id, created_at DESC, id);


CREATE TRIGGER archive_room_delete_guard BEFORE UPDATE OF archive_deleted_at ON public.team_rooms FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_room_deletion();


CREATE TRIGGER catalog_binding_revision BEFORE UPDATE ON public.agent_catalog_bindings FOR EACH ROW EXECUTE FUNCTION public.synbeat_catalog_grant_transition();


CREATE TRIGGER catalog_install_revision BEFORE UPDATE ON public.catalog_installs FOR EACH ROW EXECUTE FUNCTION public.synbeat_catalog_grant_transition();


CREATE TRIGGER catalog_item_transition BEFORE UPDATE ON public.catalog_items FOR EACH ROW EXECUTE FUNCTION public.synbeat_catalog_item_transition();


CREATE TRIGGER catalog_review_transition BEFORE UPDATE ON public.catalog_versions FOR EACH ROW EXECUTE FUNCTION public.synbeat_catalog_review_transition();


CREATE TRIGGER change_set_environment_guard BEFORE INSERT OR UPDATE OF released_at ON public.execution_workspace_fences FOR EACH ROW EXECUTE FUNCTION public.synbeat_change_set_environment_guard();


CREATE TRIGGER change_set_event AFTER UPDATE ON public.work_change_sets FOR EACH ROW EXECUTE FUNCTION public.synbeat_change_set_event();


CREATE TRIGGER change_set_files_event AFTER UPDATE OF status ON public.work_change_sets FOR EACH ROW EXECUTE FUNCTION public.synbeat_change_set_files_event();


CREATE TRIGGER change_set_guard BEFORE UPDATE ON public.work_change_sets FOR EACH ROW EXECUTE FUNCTION public.synbeat_change_set_guard();


CREATE TRIGGER change_set_inbox_event AFTER INSERT OR UPDATE OF read_at ON public.notification_inbox FOR EACH ROW WHEN ((new.change_set_id IS NOT NULL)) EXECUTE FUNCTION public.synbeat_task_inbox_event();


CREATE TRIGGER change_set_notification AFTER UPDATE OF status ON public.work_change_sets FOR EACH ROW EXECUTE FUNCTION public.synbeat_change_set_notification();


CREATE TRIGGER change_set_path_guard BEFORE INSERT ON public.work_change_set_files FOR EACH ROW EXECUTE FUNCTION public.synbeat_change_set_path_guard();


CREATE CONSTRAINT TRIGGER change_set_sealed AFTER INSERT ON public.work_change_sets DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.synbeat_change_set_sealed();


CREATE TRIGGER close_execution_approvals AFTER UPDATE OF state, attempt ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.synbeat_close_execution_approvals();


CREATE TRIGGER close_execution_tools AFTER UPDATE OF state, attempt ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.synbeat_close_execution_tools();


CREATE CONSTRAINT TRIGGER delegation_delivery_committed AFTER UPDATE ON public.work_assistant_delegations DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.synbeat_delegation_delivery_guard();


CREATE TRIGGER delegation_inputs_guard BEFORE INSERT ON public.work_assistant_delegations FOR EACH ROW EXECUTE FUNCTION public.synbeat_delegation_inputs_guard();


CREATE TRIGGER device_catalog_immutable BEFORE UPDATE OF device_catalog ON public.execution_attempts FOR EACH ROW EXECUTE FUNCTION public.synbeat_device_catalog_immutable();


CREATE TRIGGER direct_inbox_event AFTER UPDATE OF dismissed_at ON public.notification_inbox FOR EACH ROW WHEN (((new.thread_id IS NOT NULL) AND (old.dismissed_at IS DISTINCT FROM new.dismissed_at))) EXECUTE FUNCTION public.synbeat_capture_direct_event();


CREATE TRIGGER direct_inbox_insert AFTER INSERT ON public.direct_messages FOR EACH ROW EXECUTE FUNCTION public.synbeat_direct_inbox_insert();


CREATE TRIGGER direct_message_event AFTER INSERT ON public.direct_messages FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_direct_event();


CREATE TRIGGER direct_read_event AFTER INSERT OR UPDATE ON public.direct_read_cursors FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_direct_event();


CREATE TRIGGER discussion_inbox_event AFTER INSERT ON public.notification_inbox FOR EACH ROW WHEN ((new.discussion_message_id IS NOT NULL)) EXECUTE FUNCTION public.synbeat_task_inbox_event();


CREATE TRIGGER discussion_notification AFTER INSERT ON public.work_discussion_messages FOR EACH ROW EXECUTE FUNCTION public.synbeat_discussion_notification();


CREATE TRIGGER discussion_read_guard BEFORE INSERT OR UPDATE ON public.work_discussion_read_cursors FOR EACH ROW EXECUTE FUNCTION public.synbeat_discussion_read_guard();


CREATE TRIGGER discussion_sequence BEFORE INSERT ON public.work_discussion_messages FOR EACH ROW EXECUTE FUNCTION public.synbeat_discussion_sequence();


CREATE TRIGGER execution_device_selection BEFORE INSERT ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_device_execution_selection();


CREATE TRIGGER execution_files_guard BEFORE INSERT OR UPDATE ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.synbeat_execution_files_guard();


CREATE TRIGGER execution_policy_audit AFTER INSERT OR UPDATE ON public.execution_policies FOR EACH ROW EXECUTE FUNCTION public.synbeat_audit_execution_policy();


CREATE TRIGGER execution_schedule_suppression BEFORE INSERT OR UPDATE OF publication_suppressed ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.synbeat_validate_schedule_suppression();


CREATE TRIGGER execution_target_snapshot BEFORE INSERT OR UPDATE OF id, organization_id, user_id, agent_owner_user_id, session_id, room_id, agent_id, workspace_id ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_execution_target();


CREATE TRIGGER hub_approval_event AFTER INSERT OR UPDATE OF status ON public.execution_approvals FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_execution_event();


CREATE TRIGGER hub_avatar_event AFTER UPDATE OF avatar_data_url ON public.users FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_avatar_event();


CREATE TRIGGER hub_event_capture AFTER INSERT ON public.team_room_messages FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_hub_event();


CREATE TRIGGER hub_event_capture AFTER INSERT ON public.work_discussion_messages FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_hub_event();


CREATE TRIGGER hub_event_capture AFTER INSERT OR UPDATE ON public.work_discussion_read_cursors FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_hub_event();


CREATE TRIGGER hub_event_capture AFTER INSERT ON public.workflow_events FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_hub_event();


CREATE TRIGGER hub_execution_event AFTER INSERT OR UPDATE OF state, attempt ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_execution_event();


CREATE TRIGGER hub_membership_event AFTER INSERT OR DELETE OR UPDATE ON public.team_room_agents FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_membership_event();


CREATE TRIGGER hub_membership_event AFTER INSERT OR UPDATE ON public.workspace_members FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_membership_event();


CREATE TRIGGER hub_pin_event AFTER INSERT OR DELETE ON public.team_room_pins FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_pin_event();


CREATE TRIGGER hub_room_metadata_event AFTER INSERT OR UPDATE OF name, description, conversation_kind, steward_agent_id ON public.team_rooms FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_workspace_event();


CREATE TRIGGER hub_workspace_event AFTER INSERT OR UPDATE OF name, status ON public.workspaces FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_workspace_event();


CREATE TRIGGER managed_execution_source BEFORE INSERT ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_managed_source();


CREATE TRIGGER membership_epoch BEFORE UPDATE ON public.memberships FOR EACH ROW EXECUTE FUNCTION public.synbeat_membership_epoch();


CREATE TRIGGER official_model_admission BEFORE INSERT ON public.model_usage FOR EACH ROW WHEN ((new.purpose = 'execution'::text)) EXECUTE FUNCTION public.synbeat_admit_official_model();


CREATE TRIGGER official_session_adoption BEFORE INSERT ON public.official_model_models FOR EACH ROW EXECUTE FUNCTION public.synbeat_check_official_session_bindings();


CREATE TRIGGER portable_skill_revision BEFORE UPDATE ON public.agent_portable_skill_bindings FOR EACH ROW EXECUTE FUNCTION public.synbeat_catalog_grant_transition();


CREATE TRIGGER released_workspace_files_event AFTER UPDATE OF released_at ON public.execution_workspace_fences FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_released_workspace_files();


CREATE TRIGGER renew_dispatched_cloud_commands AFTER UPDATE OF expires_at ON public.execution_tool_grants FOR EACH ROW WHEN (((old.status = 'issued'::text) AND (new.status = 'issued'::text) AND (new.expires_at > old.expires_at) AND (new.previous_payload_digest = old.payload_digest) AND ((new.payload #>> '{toolExecution,scope,nodeId}'::text[]) = 'cloud-sandbox'::text))) EXECUTE FUNCTION public.synbeat_extend_cloud_command();


CREATE TRIGGER review_notice_decided AFTER INSERT ON public.workflow_reviews FOR EACH ROW EXECUTE FUNCTION public.synbeat_review_notice_resolved();


CREATE TRIGGER review_notice_finished AFTER UPDATE OF state ON public.workflow_nodes FOR EACH ROW WHEN (((old.state IS DISTINCT FROM new.state) AND (new.state = ANY (ARRAY['completed'::text, 'rejected'::text, 'failed'::text, 'cancelled'::text, 'skipped'::text])))) EXECUTE FUNCTION public.synbeat_review_notice_resolved();


CREATE TRIGGER revoke_room_invitations AFTER UPDATE OF role, status ON public.memberships FOR EACH ROW EXECUTE FUNCTION public.synbeat_revoke_room_invitations();


CREATE TRIGGER revoke_room_invitations AFTER UPDATE OF status ON public.users FOR EACH ROW EXECUTE FUNCTION public.synbeat_revoke_room_invitations();


CREATE TRIGGER room_announcement_event AFTER UPDATE OF announcement ON public.team_rooms FOR EACH ROW WHEN ((old.announcement IS DISTINCT FROM new.announcement)) EXECUTE FUNCTION public.synbeat_announcement_event();


CREATE TRIGGER room_announcement_guard BEFORE UPDATE OF announcement, announced_by_user_id, announced_at ON public.team_rooms FOR EACH ROW WHEN ((OLD.announcement, OLD.announced_by_user_id, OLD.announced_at) IS DISTINCT FROM (NEW.announcement, NEW.announced_by_user_id, NEW.announced_at)) EXECUTE FUNCTION public.synbeat_announcement_guard();


CREATE TRIGGER room_authority_version BEFORE INSERT OR UPDATE ON public.room_execution_settings FOR EACH ROW EXECUTE FUNCTION public.synbeat_execution_authority_version();


CREATE TRIGGER room_inbox_event AFTER UPDATE OF dismissed_at ON public.notification_inbox FOR EACH ROW WHEN (((new.room_id IS NOT NULL) AND (old.dismissed_at IS DISTINCT FROM new.dismissed_at))) EXECUTE FUNCTION public.synbeat_room_inbox_event();


CREATE TRIGGER room_mention_insert AFTER INSERT ON public.team_room_messages FOR EACH ROW EXECUTE FUNCTION public.synbeat_room_mention_insert();


CREATE TRIGGER room_read_event AFTER INSERT OR UPDATE ON public.team_room_read_cursors FOR EACH ROW EXECUTE FUNCTION public.synbeat_capture_room_read_event();


CREATE TRIGGER runtime_audit_approval AFTER INSERT OR UPDATE OF status ON public.execution_approvals FOR EACH ROW EXECUTE FUNCTION public.synbeat_record_runtime_audit();


CREATE TRIGGER runtime_audit_job AFTER INSERT OR UPDATE OF state ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.synbeat_record_runtime_audit();


CREATE TRIGGER session_authority_version BEFORE INSERT OR UPDATE ON public.session_execution_settings FOR EACH ROW EXECUTE FUNCTION public.synbeat_execution_authority_version();


CREATE TRIGGER task_inbox_event AFTER INSERT OR UPDATE OF read_at ON public.notification_inbox FOR EACH ROW WHEN ((new.task_node_id IS NOT NULL)) EXECUTE FUNCTION public.synbeat_task_inbox_event();


CREATE TRIGGER task_notification AFTER INSERT OR UPDATE OF state ON public.workflow_nodes FOR EACH ROW EXECUTE FUNCTION public.synbeat_task_notification();


CREATE TRIGGER team_work_job_guard BEFORE INSERT OR UPDATE OF work_delegation_id ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_team_work_job();


CREATE TRIGGER work_delegation_guard BEFORE INSERT OR UPDATE ON public.work_assistant_delegations FOR EACH ROW EXECUTE FUNCTION public.synbeat_delegation_guard();


CREATE TRIGGER work_item_archive_guard BEFORE UPDATE ON public.work_items FOR EACH ROW EXECUTE FUNCTION public.synbeat_work_item_archive_guard();


CREATE TRIGGER workflow_authorizations_frozen BEFORE UPDATE OF authorizations, membership_version ON public.workflow_runs FOR EACH ROW EXECUTE FUNCTION public.synbeat_start_workflow_authorizations();


CREATE CONSTRAINT TRIGGER workflow_delivery_committed AFTER INSERT ON public.workflow_delivery_files DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.synbeat_workflow_delivery_committed();


CREATE TRIGGER workflow_draft_admission BEFORE INSERT ON public.model_usage FOR EACH ROW WHEN ((new.purpose = 'workflow_draft'::text)) EXECUTE FUNCTION public.synbeat_admit_workflow_draft();


CREATE TRIGGER workflow_execution_guard BEFORE INSERT OR UPDATE ON public.workflow_nodes FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_workflow_execution();


CREATE TRIGGER workflow_inputs_guard BEFORE INSERT OR UPDATE ON public.workflow_nodes FOR EACH ROW EXECUTE FUNCTION public.synbeat_workflow_inputs_guard();


CREATE TRIGGER workflow_iteration_guard BEFORE INSERT OR UPDATE ON public.workflow_nodes FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_workflow_iteration();


CREATE TRIGGER workflow_loop_turn_guard BEFORE INSERT ON public.workflow_loop_turns FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_workflow_loop_turn();


CREATE TRIGGER workflow_node_assignee_guard BEFORE INSERT OR UPDATE OF assignee_user_id, workflow_id, station_id ON public.workflow_nodes FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_workflow_assignee();


CREATE TRIGGER workflow_node_data_guard BEFORE INSERT OR UPDATE ON public.workflow_nodes FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_workflow_node_data();


CREATE TRIGGER workflow_prepared_transition BEFORE UPDATE OF state ON public.workflow_runs FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_prepared_workflow();


CREATE TRIGGER workflow_review_completion_guard BEFORE UPDATE OF state ON public.workflow_nodes FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_workflow_review_completion();


CREATE TRIGGER workflow_review_deadline_guard BEFORE INSERT ON public.workflow_reviews FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_workflow_review_deadline();


CREATE TRIGGER workflow_review_guard BEFORE INSERT ON public.workflow_reviews FOR EACH ROW EXECUTE FUNCTION public.synbeat_guard_workflow_review();


CREATE TRIGGER workflow_work_item AFTER INSERT ON public.workflow_runs FOR EACH ROW EXECUTE FUNCTION public.synbeat_create_work_item();


CREATE TRIGGER working_copy_path_guard BEFORE INSERT ON public.execution_working_copy_files FOR EACH ROW EXECUTE FUNCTION public.synbeat_working_copy_path_guard();


CREATE TRIGGER working_copy_publication_guard BEFORE UPDATE OF state ON public.execution_jobs FOR EACH ROW EXECUTE FUNCTION public.synbeat_working_copy_publication_guard();


CREATE CONSTRAINT TRIGGER working_copy_sealed AFTER INSERT ON public.execution_working_copies DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION public.synbeat_working_copy_sealed();


ALTER TABLE ONLY public.agent_catalog_bindings
    ADD CONSTRAINT agent_catalog_bindings_item_id_version_id_fkey FOREIGN KEY (item_id, version_id) REFERENCES public.catalog_versions(item_id, id);


ALTER TABLE ONLY public.agent_catalog_bindings
    ADD CONSTRAINT agent_catalog_bindings_organization_id_owner_user_id_agent_fkey FOREIGN KEY (organization_id, owner_user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.agent_catalog_bindings
    ADD CONSTRAINT agent_catalog_bindings_organization_id_workspace_id_item_i_fkey FOREIGN KEY (organization_id, workspace_id, item_id) REFERENCES public.catalog_installs(organization_id, workspace_id, item_id);


ALTER TABLE ONLY public.agent_homes
    ADD CONSTRAINT agent_homes_organization_id_user_id_agent_id_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.agent_memories
    ADD CONSTRAINT agent_memories_organization_id_user_id_agent_id_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.memory_calls
    ADD CONSTRAINT agent_memory_calls_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.memory_calls
    ADD CONSTRAINT agent_memory_calls_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.agent_memory_versions
    ADD CONSTRAINT agent_memory_versions_organization_id_user_id_agent_id_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.agent_model_bindings
    ADD CONSTRAINT agent_model_bindings_organization_id_user_id_agent_id_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.agent_model_bindings
    ADD CONSTRAINT agent_model_bindings_provider_organization_id_fkey FOREIGN KEY (provider_organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.agent_portable_skill_bindings
    ADD CONSTRAINT agent_portable_skill_bindings_item_id_version_id_fkey FOREIGN KEY (item_id, version_id) REFERENCES public.catalog_versions(item_id, id);


ALTER TABLE ONLY public.agent_portable_skill_bindings
    ADD CONSTRAINT agent_portable_skill_bindings_organization_id_owner_user_i_fkey FOREIGN KEY (organization_id, owner_user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.agent_routine_runs
    ADD CONSTRAINT agent_routine_runs_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.runtime_audit_events(id);


ALTER TABLE ONLY public.agent_routine_runs
    ADD CONSTRAINT agent_routine_runs_job_id_fkey FOREIGN KEY (job_id) REFERENCES public.execution_jobs(id);


ALTER TABLE ONLY public.agent_routine_runs
    ADD CONSTRAINT agent_routine_runs_organization_id_user_id_routine_id_fkey FOREIGN KEY (organization_id, user_id, routine_id) REFERENCES public.agent_routines(organization_id, user_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.agent_routines
    ADD CONSTRAINT agent_routines_organization_id_user_id_agent_id_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.agent_routines
    ADD CONSTRAINT agent_routines_organization_id_user_id_agent_id_session_id_fkey FOREIGN KEY (organization_id, user_id, agent_id, session_id) REFERENCES public.sessions(organization_id, user_id, agent_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.agent_routines
    ADD CONSTRAINT agent_routines_room_id_fkey FOREIGN KEY (room_id) REFERENCES public.team_rooms(id) ON DELETE CASCADE;


ALTER TABLE ONLY public.agent_runtime_bindings
    ADD CONSTRAINT agent_runtime_bindings_organization_id_user_id_agent_id_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.agent_runtime_bindings
    ADD CONSTRAINT agent_runtime_bindings_organization_id_user_id_connection__fkey FOREIGN KEY (organization_id, user_id, connection_id) REFERENCES public.native_runtime_connections(organization_id, user_id, id);


ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_organization_id_user_id_workspace_id_fkey FOREIGN KEY (organization_id, user_id, workspace_id) REFERENCES public.workspaces(organization_id, user_id, id);


ALTER TABLE ONLY public.agents
    ADD CONSTRAINT agents_organization_id_user_id_workspace_id_workspace_visi_fkey FOREIGN KEY (organization_id, user_id, workspace_id, workspace_visibility) REFERENCES public.workspaces(organization_id, user_id, id, visibility);


ALTER TABLE ONLY public.catalog_events
    ADD CONSTRAINT catalog_events_actor_user_id_fkey FOREIGN KEY (actor_user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.catalog_events
    ADD CONSTRAINT catalog_events_item_id_fkey FOREIGN KEY (item_id) REFERENCES public.catalog_items(id);


ALTER TABLE ONLY public.catalog_events
    ADD CONSTRAINT catalog_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.catalog_installs
    ADD CONSTRAINT catalog_installs_installed_by_user_id_fkey FOREIGN KEY (installed_by_user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.catalog_installs
    ADD CONSTRAINT catalog_installs_item_id_version_id_fkey FOREIGN KEY (item_id, version_id) REFERENCES public.catalog_versions(item_id, id);


ALTER TABLE ONLY public.catalog_installs
    ADD CONSTRAINT catalog_installs_organization_id_workspace_id_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES public.workspaces(organization_id, id);


ALTER TABLE ONLY public.catalog_items
    ADD CONSTRAINT catalog_items_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.catalog_items
    ADD CONSTRAINT catalog_items_organization_id_id_current_version_id_fkey FOREIGN KEY (organization_id, id, current_version_id) REFERENCES public.catalog_versions(organization_id, item_id, id);


ALTER TABLE ONLY public.catalog_items
    ADD CONSTRAINT catalog_items_organization_id_workspace_id_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES public.workspaces(organization_id, id);


ALTER TABLE ONLY public.catalog_items
    ADD CONSTRAINT catalog_items_owner_user_id_fkey FOREIGN KEY (owner_user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.catalog_versions
    ADD CONSTRAINT catalog_versions_organization_id_item_id_kind_fkey FOREIGN KEY (organization_id, item_id, kind) REFERENCES public.catalog_items(organization_id, id, kind);


ALTER TABLE ONLY public.catalog_versions
    ADD CONSTRAINT catalog_versions_published_by_user_id_fkey FOREIGN KEY (published_by_user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.catalog_versions
    ADD CONSTRAINT catalog_versions_reviewed_by_user_id_fkey FOREIGN KEY (reviewed_by_user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.device_file_payloads
    ADD CONSTRAINT device_file_payloads_organization_id_user_id_request_id_fkey FOREIGN KEY (organization_id, user_id, request_id) REFERENCES public.device_file_requests(organization_id, user_id, id);


ALTER TABLE ONLY public.device_file_payloads
    ADD CONSTRAINT device_file_payloads_request_id_fkey FOREIGN KEY (request_id) REFERENCES public.device_file_requests(id);


ALTER TABLE ONLY public.device_file_requests
    ADD CONSTRAINT device_file_requests_organization_id_user_id_node_id_fkey FOREIGN KEY (organization_id, user_id, node_id) REFERENCES public.execution_devices(organization_id, user_id, id);


ALTER TABLE ONLY public.device_file_requests
    ADD CONSTRAINT device_file_requests_organization_id_user_id_workspace_gra_fkey FOREIGN KEY (organization_id, user_id, workspace_grant_id) REFERENCES public.device_workspace_grants(organization_id, user_id, id);


ALTER TABLE ONLY public.device_workspace_grants
    ADD CONSTRAINT device_workspace_grants_organization_id_user_id_agent_id_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.device_workspace_grants
    ADD CONSTRAINT device_workspace_grants_organization_id_user_id_node_id_fkey FOREIGN KEY (organization_id, user_id, node_id) REFERENCES public.execution_devices(organization_id, user_id, id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT direct_inbox_organization_id_thread_id_message_id_fkey FOREIGN KEY (organization_id, thread_id, message_id) REFERENCES public.direct_messages(organization_id, thread_id, id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT direct_inbox_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.direct_messages
    ADD CONSTRAINT direct_messages_organization_id_thread_id_fkey FOREIGN KEY (organization_id, thread_id) REFERENCES public.direct_threads(organization_id, id);


ALTER TABLE ONLY public.direct_messages
    ADD CONSTRAINT direct_messages_sender_user_id_fkey FOREIGN KEY (sender_user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.direct_read_cursors
    ADD CONSTRAINT direct_read_cursors_organization_id_thread_id_fkey FOREIGN KEY (organization_id, thread_id) REFERENCES public.direct_threads(organization_id, id);


ALTER TABLE ONLY public.direct_read_cursors
    ADD CONSTRAINT direct_read_cursors_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.direct_threads
    ADD CONSTRAINT direct_threads_organization_id_high_user_id_fkey FOREIGN KEY (organization_id, high_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.direct_threads
    ADD CONSTRAINT direct_threads_organization_id_low_user_id_fkey FOREIGN KEY (organization_id, low_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.execution_approvals
    ADD CONSTRAINT execution_approvals_decided_by_fkey FOREIGN KEY (decided_by) REFERENCES public.users(id);


ALTER TABLE ONLY public.execution_approvals
    ADD CONSTRAINT execution_approvals_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.execution_approvals
    ADD CONSTRAINT execution_approvals_organization_id_user_id_job_id_workspa_fkey FOREIGN KEY (organization_id, user_id, job_id, workspace_id, agent_id) REFERENCES public.execution_jobs(organization_id, user_id, id, workspace_id, agent_id);


ALTER TABLE ONLY public.execution_attempts
    ADD CONSTRAINT execution_attempts_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_devices
    ADD CONSTRAINT execution_devices_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.execution_dispatch
    ADD CONSTRAINT execution_dispatch_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_dispatch
    ADD CONSTRAINT execution_dispatch_request_message_id_fkey FOREIGN KEY (request_message_id) REFERENCES public.team_room_messages(id);


ALTER TABLE ONLY public.execution_environment_bindings
    ADD CONSTRAINT execution_environment_binding_organization_id_environment__fkey FOREIGN KEY (organization_id, environment_id) REFERENCES public.execution_environments(organization_id, id);


ALTER TABLE ONLY public.execution_environment_bindings
    ADD CONSTRAINT execution_environment_binding_organization_id_user_id_job__fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_environment_bindings
    ADD CONSTRAINT execution_environment_bindings_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.execution_environments
    ADD CONSTRAINT execution_environments_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.execution_environments
    ADD CONSTRAINT execution_environments_organization_id_user_id_job_id_work_fkey FOREIGN KEY (organization_id, user_id, job_id, workspace_id, agent_id) REFERENCES public.execution_jobs(organization_id, user_id, id, workspace_id, agent_id);


ALTER TABLE ONLY public.execution_grants
    ADD CONSTRAINT execution_grants_agent_owner_user_id_fkey FOREIGN KEY (agent_owner_user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.execution_grants
    ADD CONSTRAINT execution_grants_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.execution_grants
    ADD CONSTRAINT execution_grants_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_grants
    ADD CONSTRAINT execution_grants_provider_organization_id_fkey FOREIGN KEY (provider_organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_jobs_organization_id_agent_owner_user_id_agent_i_fkey FOREIGN KEY (organization_id, agent_owner_user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_jobs_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_jobs_organization_id_room_id_workspace_id_fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_jobs_organization_id_workspace_id_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES public.workspaces(organization_id, id);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_jobs_private_session_owner FOREIGN KEY (organization_id, user_id, agent_id, session_id) REFERENCES public.sessions(organization_id, user_id, agent_id, id);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_jobs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_jobs_work_delegation_id_fkey FOREIGN KEY (work_delegation_id) REFERENCES public.work_assistant_delegations(id);


ALTER TABLE ONLY public.execution_model_requests
    ADD CONSTRAINT execution_model_requests_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_policies
    ADD CONSTRAINT execution_policies_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.execution_policies
    ADD CONSTRAINT execution_policies_organization_id_workspace_id_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES public.workspaces(organization_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.execution_progress
    ADD CONSTRAINT execution_progress_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.execution_progress
    ADD CONSTRAINT execution_progress_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_published_room FOREIGN KEY (organization_id, room_id, published_room_message_id) REFERENCES public.team_room_messages(organization_id, room_id, id) DEFERRABLE;


ALTER TABLE ONLY public.execution_jobs
    ADD CONSTRAINT execution_published_run FOREIGN KEY (organization_id, user_id, published_run_id) REFERENCES public.runs(organization_id, user_id, id) DEFERRABLE;


ALTER TABLE ONLY public.execution_review_acknowledgements
    ADD CONSTRAINT execution_review_acknowledgem_organization_id_user_id_job__fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_review_acknowledgements
    ADD CONSTRAINT execution_review_acknowledgements_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.execution_schedule_calls
    ADD CONSTRAINT execution_schedule_calls_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.execution_schedule_calls
    ADD CONSTRAINT execution_schedule_calls_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_schedule_checks
    ADD CONSTRAINT execution_schedule_checks_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.execution_schedule_checks
    ADD CONSTRAINT execution_schedule_checks_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_schedule_runs
    ADD CONSTRAINT execution_schedule_runs_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_schedule_runs
    ADD CONSTRAINT execution_schedule_runs_organization_id_user_id_schedule_i_fkey FOREIGN KEY (organization_id, user_id, schedule_id) REFERENCES public.execution_schedules(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_schedules
    ADD CONSTRAINT execution_schedules_organization_id_agent_owner_user_id_ag_fkey FOREIGN KEY (organization_id, agent_owner_user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_schedules
    ADD CONSTRAINT execution_schedules_organization_id_room_id_fkey FOREIGN KEY (organization_id, room_id) REFERENCES public.team_rooms(organization_id, id);


ALTER TABLE ONLY public.execution_schedules
    ADD CONSTRAINT execution_schedules_organization_id_room_id_source_message_fkey FOREIGN KEY (organization_id, room_id, source_message_id) REFERENCES public.team_room_messages(organization_id, room_id, id);


ALTER TABLE ONLY public.execution_schedules
    ADD CONSTRAINT execution_schedules_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.execution_schedules
    ADD CONSTRAINT execution_schedules_organization_id_user_id_session_id_fkey FOREIGN KEY (organization_id, user_id, session_id) REFERENCES public.sessions(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_schedules
    ADD CONSTRAINT execution_schedules_organization_id_user_id_source_job_id_fkey FOREIGN KEY (organization_id, user_id, source_job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_schedules
    ADD CONSTRAINT execution_schedules_organization_id_workspace_id_workflow__fkey FOREIGN KEY (organization_id, workspace_id, workflow_id) REFERENCES public.workflow_runs(organization_id, workspace_id, id);


ALTER TABLE ONLY public.execution_steering
    ADD CONSTRAINT execution_steering_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.execution_steering
    ADD CONSTRAINT execution_steering_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_tool_calls
    ADD CONSTRAINT execution_tool_calls_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_tool_grants(job_id, attempt);


ALTER TABLE ONLY public.execution_tool_calls
    ADD CONSTRAINT execution_tool_calls_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_tool_grants
    ADD CONSTRAINT execution_tool_grants_agent_owner_user_id_fkey FOREIGN KEY (agent_owner_user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.execution_tool_grants
    ADD CONSTRAINT execution_tool_grants_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.execution_tool_grants
    ADD CONSTRAINT execution_tool_grants_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_working_copies
    ADD CONSTRAINT execution_working_copies_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.execution_working_copies
    ADD CONSTRAINT execution_working_copies_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.execution_working_copies
    ADD CONSTRAINT execution_working_copies_organization_id_workspace_id_work_fkey FOREIGN KEY (organization_id, workspace_id, workflow_id, node_id) REFERENCES public.workflow_nodes(organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.execution_working_copy_files
    ADD CONSTRAINT execution_working_copy_files_organization_id_user_id_job_i_fkey FOREIGN KEY (organization_id, user_id, job_id, attempt) REFERENCES public.execution_working_copies(organization_id, user_id, job_id, attempt);


ALTER TABLE ONLY public.execution_workspace_fences
    ADD CONSTRAINT execution_workspace_fences_organization_id_workspace_id_en_fkey FOREIGN KEY (organization_id, workspace_id, environment_id) REFERENCES public.execution_environments(organization_id, workspace_id, id);


ALTER TABLE ONLY public.hub_event_clocks
    ADD CONSTRAINT hub_event_clocks_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.hub_event_outbox
    ADD CONSTRAINT hub_event_outbox_approval_id_fkey FOREIGN KEY (approval_id) REFERENCES public.execution_approvals(id);


ALTER TABLE ONLY public.hub_event_outbox
    ADD CONSTRAINT hub_event_outbox_job_id_fkey FOREIGN KEY (job_id) REFERENCES public.execution_jobs(id);


ALTER TABLE ONLY public.hub_event_outbox
    ADD CONSTRAINT hub_event_outbox_organization_id_audience_user_id_fkey FOREIGN KEY (organization_id, audience_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.hub_event_outbox
    ADD CONSTRAINT hub_event_outbox_organization_id_direct_thread_id_fkey FOREIGN KEY (organization_id, direct_thread_id) REFERENCES public.direct_threads(organization_id, id);


ALTER TABLE ONLY public.hub_event_outbox
    ADD CONSTRAINT hub_event_outbox_organization_id_room_id_workspace_id_fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.hub_event_outbox
    ADD CONSTRAINT hub_event_outbox_organization_id_workspace_id_workflow_id_fkey FOREIGN KEY (organization_id, workspace_id, workflow_id) REFERENCES public.workflow_runs(organization_id, workspace_id, id);


ALTER TABLE ONLY public.hub_event_outbox
    ADD CONSTRAINT hub_event_workspace FOREIGN KEY (organization_id, workspace_id) REFERENCES public.workspaces(organization_id, id);


ALTER TABLE ONLY public.knowledge_bases
    ADD CONSTRAINT knowledge_bases_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.knowledge_bases
    ADD CONSTRAINT knowledge_bases_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.knowledge_documents
    ADD CONSTRAINT knowledge_documents_organization_id_kb_id_fkey FOREIGN KEY (organization_id, kb_id) REFERENCES public.knowledge_bases(organization_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.legacy_agent_memories
    ADD CONSTRAINT legacy_agent_memories_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.legacy_agent_memory_versions
    ADD CONSTRAINT legacy_agent_memory_versions_organization_id_user_id_agent_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.legacy_agent_memories(organization_id, user_id, agent_id);


ALTER TABLE ONLY public.legacy_artifacts
    ADD CONSTRAINT legacy_artifacts_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.legacy_artifacts
    ADD CONSTRAINT legacy_artifacts_organization_id_parent_table_parent_id_fkey FOREIGN KEY (organization_id, parent_table, parent_id) REFERENCES public.legacy_work_records(organization_id, source_table, source_id);


ALTER TABLE ONLY public.legacy_artifacts
    ADD CONSTRAINT legacy_artifacts_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.legacy_blob_records
    ADD CONSTRAINT legacy_blob_records_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.legacy_context_messages
    ADD CONSTRAINT legacy_context_messages_organization_id_run_id_fkey FOREIGN KEY (organization_id, run_id) REFERENCES public.legacy_context_runs(organization_id, id);


ALTER TABLE ONLY public.legacy_context_runs
    ADD CONSTRAINT legacy_context_runs_organization_id_session_id_fkey FOREIGN KEY (organization_id, session_id) REFERENCES public.legacy_context_sessions(organization_id, id);


ALTER TABLE ONLY public.legacy_context_sessions
    ADD CONSTRAINT legacy_context_sessions_organization_id_room_id_fkey FOREIGN KEY (organization_id, room_id) REFERENCES public.team_rooms(organization_id, id);


ALTER TABLE ONLY public.legacy_context_sessions
    ADD CONSTRAINT legacy_context_sessions_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.legacy_security_history
    ADD CONSTRAINT legacy_security_history_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.legacy_state_history
    ADD CONSTRAINT legacy_state_history_organization_id_room_id_fkey FOREIGN KEY (organization_id, room_id) REFERENCES public.team_rooms(organization_id, id);


ALTER TABLE ONLY public.legacy_state_history
    ADD CONSTRAINT legacy_state_history_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.legacy_work_readers
    ADD CONSTRAINT legacy_work_readers_organization_id_source_table_source_id_fkey FOREIGN KEY (organization_id, source_table, source_id) REFERENCES public.legacy_work_records(organization_id, source_table, source_id);


ALTER TABLE ONLY public.legacy_work_readers
    ADD CONSTRAINT legacy_work_readers_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.legacy_work_records
    ADD CONSTRAINT legacy_work_records_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.llm_providers
    ADD CONSTRAINT llm_providers_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.llm_providers
    ADD CONSTRAINT llm_providers_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.memberships
    ADD CONSTRAINT memberships_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.memberships
    ADD CONSTRAINT memberships_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.messages
    ADD CONSTRAINT messages_organization_id_user_id_run_id_fkey FOREIGN KEY (organization_id, user_id, run_id) REFERENCES public.runs(organization_id, user_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.mobile_device_presence
    ADD CONSTRAINT mobile_device_presence_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.model_usage
    ADD CONSTRAINT model_usage_funding_organization_id_fkey FOREIGN KEY (funding_organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.model_usage
    ADD CONSTRAINT model_usage_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_grants(job_id, attempt);


ALTER TABLE ONLY public.model_usage
    ADD CONSTRAINT model_usage_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.native_runtime_configurations
    ADD CONSTRAINT native_runtime_configurations_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.native_runtime_connections
    ADD CONSTRAINT native_runtime_connections_organization_id_user_id_node_id_fkey FOREIGN KEY (organization_id, user_id, node_id) REFERENCES public.execution_devices(organization_id, user_id, id);


ALTER TABLE ONLY public.native_runtime_tasks
    ADD CONSTRAINT native_runtime_tasks_organization_id_user_id_agent_id_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.native_runtime_tasks
    ADD CONSTRAINT native_runtime_tasks_organization_id_user_id_connection_id_fkey FOREIGN KEY (organization_id, user_id, connection_id) REFERENCES public.native_runtime_connections(organization_id, user_id, id);


ALTER TABLE ONLY public.native_runtime_tasks
    ADD CONSTRAINT native_runtime_tasks_organization_id_user_id_node_id_fkey FOREIGN KEY (organization_id, user_id, node_id) REFERENCES public.execution_devices(organization_id, user_id, id);


ALTER TABLE ONLY public.native_runtime_tasks
    ADD CONSTRAINT native_runtime_tasks_organization_id_user_id_session_id_fkey FOREIGN KEY (organization_id, user_id, session_id) REFERENCES public.sessions(organization_id, user_id, id);


ALTER TABLE ONLY public.native_runtime_tasks
    ADD CONSTRAINT native_runtime_tasks_organization_id_user_id_workspace_gra_fkey FOREIGN KEY (organization_id, user_id, workspace_grant_id) REFERENCES public.device_workspace_grants(organization_id, user_id, id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT notification_inbox_organization_id_change_set_id_fkey FOREIGN KEY (organization_id, change_set_id) REFERENCES public.work_change_sets(organization_id, id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT notification_inbox_organization_id_discussion_message_id_fkey FOREIGN KEY (organization_id, discussion_message_id) REFERENCES public.work_discussion_messages(organization_id, id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT notification_inbox_organization_id_room_id_room_message_id_fkey FOREIGN KEY (organization_id, room_id, room_message_id) REFERENCES public.team_room_messages(organization_id, room_id, id);


ALTER TABLE ONLY public.notification_inbox
    ADD CONSTRAINT notification_inbox_organization_id_task_node_id_fkey FOREIGN KEY (organization_id, task_node_id) REFERENCES public.workflow_nodes(organization_id, id);


ALTER TABLE ONLY public.official_model_models
    ADD CONSTRAINT official_model_models_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.official_model_settings
    ADD CONSTRAINT official_model_settings_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.official_template_installs
    ADD CONSTRAINT official_template_installs_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.organization_invitations
    ADD CONSTRAINT organization_invitations_accepted_by_fkey FOREIGN KEY (accepted_by) REFERENCES public.users(id);


ALTER TABLE ONLY public.organization_invitations
    ADD CONSTRAINT organization_invitations_invited_by_fkey FOREIGN KEY (invited_by) REFERENCES public.users(id);


ALTER TABLE ONLY public.organization_invitations
    ADD CONSTRAINT organization_invitations_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.pipeline_definition_events
    ADD CONSTRAINT pipeline_definition_events_organization_id_user_id_definit_fkey FOREIGN KEY (organization_id, user_id, definition_id, version) REFERENCES public.pipeline_definition_versions(organization_id, user_id, definition_id, version);


ALTER TABLE ONLY public.pipeline_definition_versions
    ADD CONSTRAINT pipeline_definition_versions_organization_id_user_id_defin_fkey FOREIGN KEY (organization_id, user_id, definition_id) REFERENCES public.pipeline_definitions(organization_id, user_id, id);


ALTER TABLE ONLY public.pipeline_definitions
    ADD CONSTRAINT pipeline_definitions_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.pipeline_definitions
    ADD CONSTRAINT pipeline_definitions_organization_id_user_id_id_version_fkey FOREIGN KEY (organization_id, user_id, id, version) REFERENCES public.pipeline_definition_versions(organization_id, user_id, definition_id, version) DEFERRABLE INITIALLY DEFERRED;


ALTER TABLE ONLY public.retired_agents
    ADD CONSTRAINT retired_agents_organization_id_user_id_agent_id_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.room_agent_memories
    ADD CONSTRAINT room_agent_memories_organization_id_owner_user_id_agent_id_fkey FOREIGN KEY (organization_id, owner_user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.room_agent_memories
    ADD CONSTRAINT room_agent_memories_organization_id_room_id_agent_id_fkey FOREIGN KEY (organization_id, room_id, agent_id) REFERENCES public.team_room_agents(organization_id, room_id, agent_id) ON DELETE CASCADE;


ALTER TABLE ONLY public.room_agent_memories
    ADD CONSTRAINT room_agent_memories_organization_id_room_id_workspace_id_fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.room_agent_memory_versions
    ADD CONSTRAINT room_agent_memory_versions_organization_id_owner_user_id_a_fkey FOREIGN KEY (organization_id, owner_user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.room_agent_memory_versions
    ADD CONSTRAINT room_agent_memory_versions_organization_id_room_id_workspa_fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.room_agent_skill_versions
    ADD CONSTRAINT room_agent_skill_versions_organization_id_owner_user_id_ag_fkey FOREIGN KEY (organization_id, owner_user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.room_agent_skill_versions
    ADD CONSTRAINT room_agent_skill_versions_organization_id_room_id_workspac_fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.room_agent_skills
    ADD CONSTRAINT room_agent_skills_item_id_version_id_fkey FOREIGN KEY (item_id, version_id) REFERENCES public.catalog_versions(item_id, id);


ALTER TABLE ONLY public.room_agent_skills
    ADD CONSTRAINT room_agent_skills_organization_id_owner_user_id_agent_id_fkey FOREIGN KEY (organization_id, owner_user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.room_agent_skills
    ADD CONSTRAINT room_agent_skills_organization_id_room_id_agent_id_fkey FOREIGN KEY (organization_id, room_id, agent_id) REFERENCES public.team_room_agents(organization_id, room_id, agent_id) ON DELETE CASCADE;


ALTER TABLE ONLY public.room_agent_skills
    ADD CONSTRAINT room_agent_skills_organization_id_room_id_workspace_id_fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.room_agent_skills
    ADD CONSTRAINT room_agent_skills_portable_binding_id_fkey FOREIGN KEY (portable_binding_id) REFERENCES public.agent_portable_skill_bindings(id);


ALTER TABLE ONLY public.room_execution_settings
    ADD CONSTRAINT room_execution_settings_organization_id_owner_user_id_agen_fkey FOREIGN KEY (organization_id, owner_user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.room_execution_settings
    ADD CONSTRAINT room_execution_settings_organization_id_room_id_agent_id_fkey FOREIGN KEY (organization_id, room_id, agent_id) REFERENCES public.team_room_agents(organization_id, room_id, agent_id) ON DELETE CASCADE;


ALTER TABLE ONLY public.room_execution_settings
    ADD CONSTRAINT room_execution_settings_organization_id_room_id_workspace__fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.team_room_messages
    ADD CONSTRAINT room_message_execution_agent FOREIGN KEY (organization_id, room_id, execution_job_id, sender_agent_id) REFERENCES public.execution_jobs(organization_id, room_id, id, agent_id);


ALTER TABLE ONLY public.team_room_messages
    ADD CONSTRAINT room_message_execution_attempt FOREIGN KEY (execution_job_id, execution_attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.room_relay_calls
    ADD CONSTRAINT room_relay_calls_organization_id_room_id_message_id_fkey FOREIGN KEY (organization_id, room_id, message_id) REFERENCES public.team_room_messages(organization_id, room_id, id);


ALTER TABLE ONLY public.room_relay_calls
    ADD CONSTRAINT room_relay_calls_organization_id_user_id_child_job_id_fkey FOREIGN KEY (organization_id, user_id, child_job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.room_relay_calls
    ADD CONSTRAINT room_relay_calls_organization_id_user_id_root_job_id_fkey FOREIGN KEY (organization_id, user_id, root_job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.room_relay_calls
    ADD CONSTRAINT room_relay_calls_organization_id_user_id_source_job_id_fkey FOREIGN KEY (organization_id, user_id, source_job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.room_relay_calls
    ADD CONSTRAINT room_relay_calls_source_job_id_source_attempt_fkey FOREIGN KEY (source_job_id, source_attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.team_room_messages
    ADD CONSTRAINT room_relay_recipient_agent FOREIGN KEY (organization_id, relay_target_agent_id) REFERENCES public.agents(organization_id, id);


ALTER TABLE ONLY public.runs
    ADD CONSTRAINT run_execution_attempt FOREIGN KEY (execution_job_id, execution_attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.runs
    ADD CONSTRAINT run_execution_owner FOREIGN KEY (organization_id, user_id, execution_job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.runs
    ADD CONSTRAINT runs_organization_id_user_id_session_id_fkey FOREIGN KEY (organization_id, user_id, session_id) REFERENCES public.sessions(organization_id, user_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.runtime_alert_acknowledgements
    ADD CONSTRAINT runtime_alert_acknowledgements_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.runtime_audit_events(id) ON DELETE CASCADE;


ALTER TABLE ONLY public.runtime_alert_acknowledgements
    ADD CONSTRAINT runtime_alert_acknowledgements_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.runtime_alert_acknowledgements
    ADD CONSTRAINT runtime_alert_acknowledgements_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.runtime_audit_events
    ADD CONSTRAINT runtime_audit_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.runtime_audit_events
    ADD CONSTRAINT runtime_audit_events_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.runtime_external_events
    ADD CONSTRAINT runtime_external_events_event_id_fkey FOREIGN KEY (event_id) REFERENCES public.runtime_audit_events(id) ON DELETE CASCADE;


ALTER TABLE ONLY public.runtime_external_events
    ADD CONSTRAINT runtime_external_events_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.session_context_checkpoints
    ADD CONSTRAINT session_context_checkpoints_organization_id_user_id_agent__fkey FOREIGN KEY (organization_id, user_id, agent_id, session_id) REFERENCES public.sessions(organization_id, user_id, agent_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.session_execution_settings
    ADD CONSTRAINT session_device_grant_owner FOREIGN KEY (organization_id, user_id, device_grant_id) REFERENCES public.device_workspace_grants(organization_id, user_id, id);


ALTER TABLE ONLY public.session_execution_settings
    ADD CONSTRAINT session_execution_settings_organization_id_user_id_agent_i_fkey FOREIGN KEY (organization_id, user_id, agent_id, session_id) REFERENCES public.sessions(organization_id, user_id, agent_id, id) ON DELETE CASCADE;


ALTER TABLE ONLY public.session_execution_settings
    ADD CONSTRAINT session_execution_settings_organization_id_user_id_workspa_fkey FOREIGN KEY (organization_id, user_id, workspace_id) REFERENCES public.workspaces(organization_id, user_id, id);


ALTER TABLE ONLY public.session_execution_settings
    ADD CONSTRAINT session_execution_settings_provider_organization_id_fkey FOREIGN KEY (provider_organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_organization_id_user_id_agent_id_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_organization_id_user_id_workspace_id_fkey FOREIGN KEY (organization_id, user_id, workspace_id) REFERENCES public.workspaces(organization_id, user_id, id);


ALTER TABLE ONLY public.sessions
    ADD CONSTRAINT sessions_organization_id_user_id_workspace_id_workspace_vi_fkey FOREIGN KEY (organization_id, user_id, workspace_id, workspace_visibility) REFERENCES public.workspaces(organization_id, user_id, id, visibility);


ALTER TABLE ONLY public.team_contacts
    ADD CONSTRAINT team_contacts_organization_id_contact_user_id_fkey FOREIGN KEY (organization_id, contact_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.team_contacts
    ADD CONSTRAINT team_contacts_organization_id_owner_user_id_fkey FOREIGN KEY (organization_id, owner_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.team_management_calls
    ADD CONSTRAINT team_management_calls_job_id_attempt_fkey FOREIGN KEY (job_id, attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.team_management_calls
    ADD CONSTRAINT team_management_calls_organization_id_room_id_message_id_fkey FOREIGN KEY (organization_id, room_id, message_id) REFERENCES public.team_room_messages(organization_id, room_id, id);


ALTER TABLE ONLY public.team_management_calls
    ADD CONSTRAINT team_management_calls_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.team_room_agents
    ADD CONSTRAINT team_room_agents_organization_id_owner_user_id_agent_id_fkey FOREIGN KEY (organization_id, owner_user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.team_room_agents
    ADD CONSTRAINT team_room_agents_organization_id_room_id_workspace_id_fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.team_room_agents
    ADD CONSTRAINT team_room_agents_organization_id_workspace_id_owner_user_i_fkey FOREIGN KEY (organization_id, workspace_id, owner_user_id) REFERENCES public.workspace_members(organization_id, workspace_id, user_id);


ALTER TABLE ONLY public.team_room_invitations
    ADD CONSTRAINT team_room_invitations_accepted_by_fkey FOREIGN KEY (accepted_by) REFERENCES public.users(id);


ALTER TABLE ONLY public.team_room_invitations
    ADD CONSTRAINT team_room_invitations_invited_by_fkey FOREIGN KEY (invited_by) REFERENCES public.users(id);


ALTER TABLE ONLY public.team_room_invitations
    ADD CONSTRAINT team_room_invitations_organization_id_room_id_workspace_id_fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.team_room_memory_proposals
    ADD CONSTRAINT team_room_memory_proposals_organization_id_created_by_use_fkey1 FOREIGN KEY (organization_id, created_by_user_id, source_job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.team_room_memory_proposals
    ADD CONSTRAINT team_room_memory_proposals_organization_id_created_by_user_fkey FOREIGN KEY (organization_id, created_by_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.team_room_memory_proposals
    ADD CONSTRAINT team_room_memory_proposals_organization_id_reviewed_by_use_fkey FOREIGN KEY (organization_id, reviewed_by_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.team_room_memory_proposals
    ADD CONSTRAINT team_room_memory_proposals_organization_id_room_id_source__fkey FOREIGN KEY (organization_id, room_id, source_proposal_id) REFERENCES public.team_room_memory_proposals(organization_id, room_id, id);


ALTER TABLE ONLY public.team_room_memory_proposals
    ADD CONSTRAINT team_room_memory_proposals_organization_id_room_id_workspa_fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.team_room_memory_proposals
    ADD CONSTRAINT team_room_memory_proposals_source_job_id_source_attempt_fkey FOREIGN KEY (source_job_id, source_attempt) REFERENCES public.execution_attempts(job_id, attempt);


ALTER TABLE ONLY public.team_room_messages
    ADD CONSTRAINT team_room_messages_organization_id_room_id_fkey FOREIGN KEY (organization_id, room_id) REFERENCES public.team_rooms(organization_id, id);


ALTER TABLE ONLY public.team_room_messages
    ADD CONSTRAINT team_room_messages_organization_id_room_id_reply_to_messag_fkey FOREIGN KEY (organization_id, room_id, reply_to_message_id) REFERENCES public.team_room_messages(organization_id, room_id, id);


ALTER TABLE ONLY public.team_room_messages
    ADD CONSTRAINT team_room_messages_sender_user_id_fkey FOREIGN KEY (sender_user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.team_room_messages
    ADD CONSTRAINT team_room_messages_work_delegation_id_fkey FOREIGN KEY (work_delegation_id) REFERENCES public.work_assistant_delegations(id);


ALTER TABLE ONLY public.team_room_messages
    ADD CONSTRAINT team_room_messages_workflow_node_id_fkey FOREIGN KEY (workflow_node_id) REFERENCES public.workflow_nodes(id);


ALTER TABLE ONLY public.team_room_pins
    ADD CONSTRAINT team_room_pins_organization_id_pinned_by_user_id_fkey FOREIGN KEY (organization_id, pinned_by_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.team_room_pins
    ADD CONSTRAINT team_room_pins_organization_id_room_id_message_id_fkey FOREIGN KEY (organization_id, room_id, message_id) REFERENCES public.team_room_messages(organization_id, room_id, id);


ALTER TABLE ONLY public.team_room_read_cursors
    ADD CONSTRAINT team_room_read_cursors_organization_id_room_id_fkey FOREIGN KEY (organization_id, room_id) REFERENCES public.team_rooms(organization_id, id);


ALTER TABLE ONLY public.team_room_read_cursors
    ADD CONSTRAINT team_room_read_cursors_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.team_rooms
    ADD CONSTRAINT team_rooms_announced_by_user_id_fkey FOREIGN KEY (announced_by_user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.team_rooms
    ADD CONSTRAINT team_rooms_created_by_user_id_fkey FOREIGN KEY (created_by_user_id) REFERENCES public.users(id);


ALTER TABLE ONLY public.team_rooms
    ADD CONSTRAINT team_rooms_organization_id_workspace_id_workspace_visibili_fkey FOREIGN KEY (organization_id, workspace_id, workspace_visibility) REFERENCES public.workspaces(organization_id, id, visibility);


ALTER TABLE ONLY public.users
    ADD CONSTRAINT users_default_organization_id_fkey FOREIGN KEY (default_organization_id) REFERENCES public.organizations(id) ON DELETE SET NULL DEFERRABLE INITIALLY DEFERRED;


ALTER TABLE ONLY public.work_assistant_delegations
    ADD CONSTRAINT work_assistant_delegations_organization_id_room_id_workspa_fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.work_assistant_delegations
    ADD CONSTRAINT work_assistant_delegations_organization_id_user_id_agent_i_fkey FOREIGN KEY (organization_id, user_id, agent_id) REFERENCES public.agents(organization_id, user_id, id);


ALTER TABLE ONLY public.work_assistant_delegations
    ADD CONSTRAINT work_assistant_delegations_organization_id_user_id_session_fkey FOREIGN KEY (organization_id, user_id, session_id) REFERENCES public.sessions(organization_id, user_id, id);


ALTER TABLE ONLY public.work_assistant_delegations
    ADD CONSTRAINT work_assistant_delegations_organization_id_workspace_id_so_fkey FOREIGN KEY (organization_id, workspace_id, source_user_id, workflow_id, work_item_id) REFERENCES public.work_items(organization_id, workspace_id, user_id, workflow_id, id);


ALTER TABLE ONLY public.work_assistant_delegations
    ADD CONSTRAINT work_assistant_delegations_organization_id_workspace_id_wo_fkey FOREIGN KEY (organization_id, workspace_id, workflow_id, node_id) REFERENCES public.workflow_nodes(organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.work_assistant_delegations
    ADD CONSTRAINT work_assistant_delegations_target_team_id_fkey FOREIGN KEY (target_team_id) REFERENCES public.team_rooms(id);


ALTER TABLE ONLY public.work_change_set_files
    ADD CONSTRAINT work_change_set_files_organization_id_workspace_id_workfl_fkey1 FOREIGN KEY (organization_id, workspace_id, workflow_id, delivery_file_id) REFERENCES public.workflow_delivery_files(organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.work_change_set_files
    ADD CONSTRAINT work_change_set_files_organization_id_workspace_id_workflo_fkey FOREIGN KEY (organization_id, workspace_id, workflow_id, change_set_id) REFERENCES public.work_change_sets(organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.work_change_sets
    ADD CONSTRAINT work_change_sets_organization_id_reviewed_by_fkey FOREIGN KEY (organization_id, reviewed_by) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.work_change_sets
    ADD CONSTRAINT work_change_sets_organization_id_rolled_back_by_fkey FOREIGN KEY (organization_id, rolled_back_by) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.work_change_sets
    ADD CONSTRAINT work_change_sets_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.work_change_sets
    ADD CONSTRAINT work_change_sets_organization_id_workspace_id_workflow_id_fkey FOREIGN KEY (organization_id, workspace_id, workflow_id) REFERENCES public.workflow_runs(organization_id, workspace_id, id);


ALTER TABLE ONLY public.work_discussion_messages
    ADD CONSTRAINT work_discussion_messages_organization_id_sender_user_id_fkey FOREIGN KEY (organization_id, sender_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.work_discussion_messages
    ADD CONSTRAINT work_discussion_messages_organization_id_workspace_id_wor_fkey1 FOREIGN KEY (organization_id, workspace_id, workflow_id, reply_to_message_id) REFERENCES public.work_discussion_messages(organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.work_discussion_messages
    ADD CONSTRAINT work_discussion_messages_organization_id_workspace_id_work_fkey FOREIGN KEY (organization_id, workspace_id, workflow_id) REFERENCES public.workflow_runs(organization_id, workspace_id, id);


ALTER TABLE ONLY public.work_discussion_read_cursors
    ADD CONSTRAINT work_discussion_read_cursors_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.work_discussion_read_cursors
    ADD CONSTRAINT work_discussion_read_cursors_organization_id_workspace_id__fkey FOREIGN KEY (organization_id, workspace_id, workflow_id) REFERENCES public.workflow_runs(organization_id, workspace_id, id);


ALTER TABLE ONLY public.work_items
    ADD CONSTRAINT work_items_organization_id_workspace_id_user_id_workflow_i_fkey FOREIGN KEY (organization_id, workspace_id, user_id, workflow_id, id) REFERENCES public.workflow_runs(organization_id, workspace_id, user_id, id, work_item_id);


ALTER TABLE ONLY public.workflow_delivery_files
    ADD CONSTRAINT workflow_delivery_files_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.workflow_delivery_files
    ADD CONSTRAINT workflow_delivery_files_organization_id_user_id_source_job_fkey FOREIGN KEY (organization_id, user_id, source_job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.workflow_delivery_files
    ADD CONSTRAINT workflow_delivery_files_organization_id_workspace_id_workf_fkey FOREIGN KEY (organization_id, workspace_id, workflow_id, node_id) REFERENCES public.workflow_nodes(organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.workflow_events
    ADD CONSTRAINT workflow_events_organization_id_actor_user_id_fkey FOREIGN KEY (organization_id, actor_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.workflow_events
    ADD CONSTRAINT workflow_events_organization_id_workspace_id_workflow_id_fkey FOREIGN KEY (organization_id, workspace_id, workflow_id) REFERENCES public.workflow_runs(organization_id, workspace_id, id);


ALTER TABLE ONLY public.workflow_events
    ADD CONSTRAINT workflow_events_organization_id_workspace_id_workflow_id_n_fkey FOREIGN KEY (organization_id, workspace_id, workflow_id, node_id) REFERENCES public.workflow_nodes(organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.workflow_loop_turns
    ADD CONSTRAINT workflow_loop_turns_organization_id_workspace_id_workflow__fkey FOREIGN KEY (organization_id, workspace_id, workflow_id, source_node_id) REFERENCES public.workflow_nodes(organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.workflow_nodes
    ADD CONSTRAINT workflow_nodes_organization_id_assignee_user_id_fkey FOREIGN KEY (organization_id, assignee_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.workflow_nodes
    ADD CONSTRAINT workflow_nodes_organization_id_user_id_job_id_fkey FOREIGN KEY (organization_id, user_id, job_id) REFERENCES public.execution_jobs(organization_id, user_id, id);


ALTER TABLE ONLY public.workflow_nodes
    ADD CONSTRAINT workflow_nodes_organization_id_user_id_workflow_id_fkey FOREIGN KEY (organization_id, user_id, workflow_id) REFERENCES public.workflow_runs(organization_id, user_id, id);


ALTER TABLE ONLY public.workflow_nodes
    ADD CONSTRAINT workflow_nodes_organization_id_workspace_id_workflow_id_fkey FOREIGN KEY (organization_id, workspace_id, workflow_id) REFERENCES public.workflow_runs(organization_id, workspace_id, id);


ALTER TABLE ONLY public.workflow_nodes
    ADD CONSTRAINT workflow_nodes_organization_id_workspace_id_workflow_id_re_fkey FOREIGN KEY (organization_id, workspace_id, workflow_id, retry_of_node_id) REFERENCES public.workflow_nodes(organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.workflow_reviews
    ADD CONSTRAINT workflow_reviews_organization_id_reviewer_user_id_fkey FOREIGN KEY (organization_id, reviewer_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.workflow_reviews
    ADD CONSTRAINT workflow_reviews_organization_id_workspace_id_workflow_id__fkey FOREIGN KEY (organization_id, workspace_id, workflow_id, node_id) REFERENCES public.workflow_nodes(organization_id, workspace_id, workflow_id, id);


ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_organization_id_room_id_source_message_id_fkey FOREIGN KEY (organization_id, room_id, source_message_id) REFERENCES public.team_room_messages(organization_id, room_id, id);


ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_organization_id_room_id_workspace_id_fkey FOREIGN KEY (organization_id, room_id, workspace_id) REFERENCES public.team_rooms(organization_id, id, workspace_id);


ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_organization_id_user_id_definition_id_defini_fkey FOREIGN KEY (organization_id, user_id, definition_id, definition_version) REFERENCES public.pipeline_definition_versions(organization_id, user_id, definition_id, version);


ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.workflow_runs
    ADD CONSTRAINT workflow_runs_organization_id_workspace_id_user_id_id_work_fkey FOREIGN KEY (organization_id, workspace_id, user_id, id, work_item_id) REFERENCES public.work_items(organization_id, workspace_id, user_id, workflow_id, id) DEFERRABLE INITIALLY DEFERRED;


ALTER TABLE ONLY public.workspace_members
    ADD CONSTRAINT workspace_members_organization_id_user_id_fkey FOREIGN KEY (organization_id, user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.workspace_members
    ADD CONSTRAINT workspace_members_organization_id_workspace_id_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES public.workspaces(organization_id, id);


ALTER TABLE ONLY public.workspace_memories
    ADD CONSTRAINT workspace_memories_organization_id_workspace_id_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES public.workspaces(organization_id, id);


ALTER TABLE ONLY public.workspace_memory_versions
    ADD CONSTRAINT workspace_memory_versions_organization_id_created_by_user__fkey FOREIGN KEY (organization_id, created_by_user_id) REFERENCES public.memberships(organization_id, user_id);


ALTER TABLE ONLY public.workspace_memory_versions
    ADD CONSTRAINT workspace_memory_versions_organization_id_workspace_id_fkey FOREIGN KEY (organization_id, workspace_id) REFERENCES public.workspaces(organization_id, id);


ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_organization_id_fkey FOREIGN KEY (organization_id) REFERENCES public.organizations(id);


ALTER TABLE ONLY public.workspaces
    ADD CONSTRAINT workspaces_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.users(id);


CREATE POLICY active_agents ON public.agents AS RESTRICTIVE USING ((NOT (EXISTS ( SELECT 1
   FROM public.retired_agents d
  WHERE (d.agent_id = agents.id)))));


ALTER TABLE public.agent_catalog_bindings ENABLE ROW LEVEL SECURITY;

CREATE POLICY agent_home_owner ON public.agent_homes USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = agent_homes.organization_id) AND (m.user_id = agent_homes.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.agent_homes ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.agent_memories ENABLE ROW LEVEL SECURITY;

CREATE POLICY agent_memory_no_legacy_insert ON public.agent_memory_versions AS RESTRICTIVE FOR INSERT WITH CHECK ((legacy_source IS NULL));


CREATE POLICY agent_memory_no_legacy_update ON public.agent_memory_versions AS RESTRICTIVE FOR UPDATE USING ((legacy_source IS NULL)) WITH CHECK ((legacy_source IS NULL));


CREATE POLICY agent_memory_owner ON public.agent_memories USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = agent_memories.organization_id) AND (m.user_id = agent_memories.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY agent_memory_owner ON public.agent_memory_versions USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = agent_memory_versions.organization_id) AND (m.user_id = agent_memory_versions.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY agent_memory_owner ON public.memory_calls USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = memory_calls.organization_id) AND (m.user_id = memory_calls.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.agent_memory_versions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.agent_model_bindings ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.agent_portable_skill_bindings ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.agent_routine_runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.agent_routines ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.agent_runtime_bindings ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.agents ENABLE ROW LEVEL SECURITY;

CREATE POLICY announcement_message_manager ON public.team_room_messages AS RESTRICTIVE FOR INSERT WITH CHECK (((announcement_text IS NULL) OR (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE ((r.id = team_room_messages.room_id) AND (r.organization_id = team_room_messages.organization_id) AND public.synbeat_workspace_access(r.workspace_id, 'manage'::text))))));


CREATE POLICY approval_insert ON public.execution_approvals FOR INSERT WITH CHECK (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (status = 'pending'::text) AND (EXISTS ( SELECT 1
   FROM public.execution_jobs j
  WHERE ((j.id = execution_approvals.job_id) AND (j.organization_id = execution_approvals.organization_id) AND (j.user_id = execution_approvals.user_id) AND (j.attempt = execution_approvals.attempt) AND (j.state = 'running'::text) AND (j.lease_expires_at > clock_timestamp()) AND (NOT (j.room_id IS DISTINCT FROM execution_approvals.room_id)) AND (COALESCE(j.session_id, ((('room:'::text || j.room_id) || ':'::text) || j.agent_id)) = execution_approvals.session_id))))));


CREATE POLICY approval_maintenance_owner ON public.execution_approvals TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY approval_update ON public.execution_approvals FOR UPDATE USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer)));


CREATE POLICY approval_visible ON public.execution_approvals FOR SELECT USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = execution_approvals.organization_id) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text)))) AND ((user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) OR ((room_id IS NOT NULL) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE ((r.id = execution_approvals.room_id) AND (r.organization_id = execution_approvals.organization_id) AND (r.workspace_id = execution_approvals.workspace_id))))))));


CREATE POLICY authorized_owner ON public.agent_model_bindings USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = agent_model_bindings.organization_id) AND (m.user_id = agent_model_bindings.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY authorized_owner ON public.execution_grants USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = execution_grants.organization_id) AND (m.user_id = execution_grants.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY binding_adoption_owner ON public.agent_model_bindings FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY catalog_binding_owner ON public.agent_catalog_bindings USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.agents a
  WHERE ((a.id = agent_catalog_bindings.agent_id) AND (a.user_id = agent_catalog_bindings.owner_user_id)))) AND (EXISTS ( SELECT 1
   FROM public.workspaces w
  WHERE (w.id = agent_catalog_bindings.workspace_id))))) WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.agents a
  WHERE ((a.id = agent_catalog_bindings.agent_id) AND (a.user_id = agent_catalog_bindings.owner_user_id)))) AND public.synbeat_catalog_workspace(workspace_id) AND ((NOT enabled) OR (EXISTS ( SELECT 1
   FROM public.catalog_installs i
  WHERE ((i.organization_id = agent_catalog_bindings.organization_id) AND (i.workspace_id = agent_catalog_bindings.workspace_id) AND (i.item_id = agent_catalog_bindings.item_id) AND (i.version_id = agent_catalog_bindings.version_id) AND (i.review_revision = agent_catalog_bindings.review_revision) AND (i.catalog_epoch = agent_catalog_bindings.catalog_epoch) AND (i.grant_id = agent_catalog_bindings.install_grant_id) AND i.enabled))))));


CREATE POLICY catalog_event_insert ON public.catalog_events FOR INSERT WITH CHECK (((actor_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND ((organization_id = current_setting('synbeat.organization_id'::text, true)) OR ((workspace_id IS NULL) AND (agent_id IS NULL) AND (EXISTS ( SELECT 1
   FROM public.catalog_items i
  WHERE ((i.id = catalog_events.item_id) AND (i.organization_id = catalog_events.organization_id) AND public.synbeat_catalog_actor(i.organization_id, i.owner_user_id, i.scope, i.workspace_id, true))))))));


CREATE POLICY catalog_event_read ON public.catalog_events FOR SELECT USING ((((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (actor_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = catalog_events.organization_id) AND (m.user_id = catalog_events.actor_user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))) OR ((workspace_id IS NULL) AND (agent_id IS NULL) AND (EXISTS ( SELECT 1
   FROM public.catalog_items i
  WHERE ((i.id = catalog_events.item_id) AND public.synbeat_catalog_actor(i.organization_id, i.owner_user_id, i.scope, i.workspace_id, true)))))));


ALTER TABLE public.catalog_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY catalog_install_read ON public.catalog_installs FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.workspaces w
  WHERE (w.id = catalog_installs.workspace_id)))));


CREATE POLICY catalog_install_write ON public.catalog_installs USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_catalog_workspace(workspace_id, true))) WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_catalog_workspace(workspace_id, true) AND (installed_by_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND ((NOT enabled) OR (EXISTS ( SELECT 1
   FROM (public.catalog_versions v
     JOIN public.catalog_items i ON ((i.id = v.item_id)))
  WHERE ((v.id = catalog_installs.version_id) AND (v.item_id = catalog_installs.item_id) AND (v.review_status = 'approved'::text) AND (v.review_revision = catalog_installs.review_revision) AND (i.grant_epoch = catalog_installs.catalog_epoch) AND (i.lifecycle_status = 'active'::text) AND ((i.scope <> 'workspace'::text) OR (i.workspace_id = catalog_installs.workspace_id))))))));


ALTER TABLE public.catalog_installs ENABLE ROW LEVEL SECURITY;

CREATE POLICY catalog_item_insert ON public.catalog_items FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (current_version_id IS NULL) AND (lifecycle_status = 'unlisted'::text) AND (revision = 1) AND (grant_epoch = 1) AND public.synbeat_catalog_actor(organization_id, owner_user_id, scope, workspace_id, false)));


CREATE POLICY catalog_item_read ON public.catalog_items FOR SELECT USING (((EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text)))) AND (public.synbeat_catalog_actor(organization_id, owner_user_id, scope, workspace_id, false) OR public.synbeat_catalog_actor(organization_id, owner_user_id, scope, workspace_id, true) OR ((lifecycle_status = ANY (ARRAY['active'::text, 'unlisted'::text])) AND (current_version_id IS NOT NULL) AND (((scope = 'public'::text) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))) OR ((organization_id = current_setting('synbeat.organization_id'::text, true)) AND ((scope = 'organization'::text) OR ((scope = 'workspace'::text) AND public.synbeat_workspace_access(workspace_id)))))))));


CREATE POLICY catalog_item_update ON public.catalog_items FOR UPDATE USING ((public.synbeat_catalog_actor(organization_id, owner_user_id, scope, workspace_id, false) OR public.synbeat_catalog_actor(organization_id, owner_user_id, scope, workspace_id, true)));


ALTER TABLE public.catalog_items ENABLE ROW LEVEL SECURITY;

CREATE POLICY catalog_no_legacy_insert ON public.catalog_items AS RESTRICTIVE FOR INSERT WITH CHECK ((legacy_source IS NULL));


CREATE POLICY catalog_no_legacy_insert ON public.catalog_versions AS RESTRICTIVE FOR INSERT WITH CHECK ((legacy_source IS NULL));


CREATE POLICY catalog_version_insert ON public.catalog_versions FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (published_by_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (review_revision = 1) AND (EXISTS ( SELECT 1
   FROM public.catalog_items i
  WHERE ((i.id = catalog_versions.item_id) AND (i.lifecycle_status <> ALL (ARRAY['suspended'::text, 'deleted'::text])) AND public.synbeat_catalog_actor(i.organization_id, i.owner_user_id, i.scope, i.workspace_id, false) AND ((catalog_versions.review_status = 'pending'::text) OR ((catalog_versions.review_status = 'approved'::text) AND (catalog_versions.reviewed_by_user_id = catalog_versions.published_by_user_id) AND public.synbeat_catalog_actor(i.organization_id, i.owner_user_id, i.scope, i.workspace_id, true))))))));


CREATE POLICY catalog_version_read ON public.catalog_versions FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.catalog_items i
  WHERE ((i.id = catalog_versions.item_id) AND (((catalog_versions.review_status = 'approved'::text) AND (i.lifecycle_status = ANY (ARRAY['active'::text, 'unlisted'::text]))) OR public.synbeat_catalog_actor(i.organization_id, i.owner_user_id, i.scope, i.workspace_id, false) OR public.synbeat_catalog_actor(i.organization_id, i.owner_user_id, i.scope, i.workspace_id, true))))));


CREATE POLICY catalog_version_review ON public.catalog_versions FOR UPDATE USING ((EXISTS ( SELECT 1
   FROM public.catalog_items i
  WHERE ((i.id = catalog_versions.item_id) AND (i.lifecycle_status <> 'deleted'::text) AND public.synbeat_catalog_actor(i.organization_id, i.owner_user_id, i.scope, i.workspace_id, true))))) WITH CHECK (((reviewed_by_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.catalog_items i
  WHERE ((i.id = catalog_versions.item_id) AND public.synbeat_catalog_actor(i.organization_id, i.owner_user_id, i.scope, i.workspace_id, true))))));


ALTER TABLE public.catalog_versions ENABLE ROW LEVEL SECURITY;

CREATE POLICY change_set_insert ON public.work_change_set_files FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND (EXISTS ( SELECT 1
   FROM ((public.workflow_runs w
     JOIN public.workspaces s ON ((s.id = w.workspace_id)))
     JOIN public.team_rooms r ON ((r.id = w.room_id)))
  WHERE ((w.id = work_change_set_files.workflow_id) AND (s.status = 'active'::text)))) AND (EXISTS ( SELECT 1
   FROM public.work_change_sets s
  WHERE ((s.id = work_change_set_files.change_set_id) AND (s.status = 'collecting'::text) AND (s.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer))))));


CREATE POLICY change_set_insert ON public.work_change_sets FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND (EXISTS ( SELECT 1
   FROM ((public.workflow_runs w
     JOIN public.workspaces s ON ((s.id = w.workspace_id)))
     JOIN public.team_rooms r ON ((r.id = w.room_id)))
  WHERE ((w.id = work_change_sets.workflow_id) AND (s.status = 'active'::text)))) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (status = 'collecting'::text) AND (version = 1) AND (reviewed_by IS NULL) AND (reviewed_at IS NULL) AND (review_reason IS NULL) AND (rolled_back_by IS NULL) AND (rolled_back_at IS NULL) AND (rollback_reason IS NULL)));


CREATE POLICY change_set_owner_read ON public.work_change_sets FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY change_set_read ON public.work_change_set_files FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM (public.workflow_runs w
     JOIN public.team_rooms r ON ((r.id = w.room_id)))
  WHERE (w.id = work_change_set_files.workflow_id)))));


CREATE POLICY change_set_read ON public.work_change_sets FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM (public.workflow_runs w
     JOIN public.team_rooms r ON ((r.id = w.room_id)))
  WHERE (w.id = work_change_sets.workflow_id)))));


CREATE POLICY change_set_update ON public.work_change_sets FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND (EXISTS ( SELECT 1
   FROM ((public.workflow_runs w
     JOIN public.workspaces s ON ((s.id = w.workspace_id)))
     JOIN public.team_rooms r ON ((r.id = w.room_id)))
  WHERE ((w.id = work_change_sets.workflow_id) AND (s.status = 'active'::text))))));


CREATE POLICY contact_owner ON public.team_contacts USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = team_contacts.organization_id) AND (m.user_id = team_contacts.owner_user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text)))))) WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = team_contacts.organization_id) AND (m.user_id = team_contacts.owner_user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text)))) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = team_contacts.organization_id) AND (m.user_id = team_contacts.contact_user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY definition_reader ON public.pipeline_definition_events FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY definition_reader ON public.pipeline_definition_versions FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY definition_reader ON public.pipeline_definitions FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY definition_update ON public.pipeline_definitions FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY definition_writer ON public.pipeline_definition_events FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY definition_writer ON public.pipeline_definition_versions FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY definition_writer ON public.pipeline_definitions FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY delegation_owner ON public.work_assistant_delegations USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = work_assistant_delegations.organization_id) AND (m.user_id = work_assistant_delegations.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY device_file_owner ON public.device_file_requests USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = device_file_requests.organization_id) AND (m.user_id = device_file_requests.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY device_file_payload_owner ON public.device_file_payloads USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = device_file_payloads.organization_id) AND (m.user_id = device_file_payloads.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.device_file_payloads ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.device_file_requests ENABLE ROW LEVEL SECURITY;

CREATE POLICY device_owner ON public.device_workspace_grants USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = device_workspace_grants.organization_id) AND (m.user_id = device_workspace_grants.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY device_owner ON public.execution_devices USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = execution_devices.organization_id) AND (m.user_id = execution_devices.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY device_owner ON public.mobile_device_presence USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = mobile_device_presence.organization_id) AND (m.user_id = mobile_device_presence.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.device_workspace_grants ENABLE ROW LEVEL SECURITY;

CREATE POLICY direct_cursor_owner ON public.direct_read_cursors USING (((user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.direct_threads t
  WHERE ((t.id = direct_read_cursors.thread_id) AND (t.organization_id = direct_read_cursors.organization_id)))))) WITH CHECK (((user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.direct_threads t
  WHERE ((t.id = direct_read_cursors.thread_id) AND (t.organization_id = direct_read_cursors.organization_id) AND (direct_read_cursors.last_sequence <= t.last_sequence))))));


CREATE POLICY direct_event_reader ON public.hub_event_outbox FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (audience_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (direct_thread_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM public.direct_threads t
  WHERE ((t.id = hub_event_outbox.direct_thread_id) AND (t.organization_id = hub_event_outbox.organization_id))))));


CREATE POLICY direct_inbox_producer ON public.notification_inbox FOR INSERT WITH CHECK ((EXISTS ( SELECT 1
   FROM (public.direct_messages m
     JOIN public.direct_threads t ON ((t.id = m.thread_id)))
  WHERE ((m.id = notification_inbox.message_id) AND (m.thread_id = notification_inbox.thread_id) AND (m.organization_id = notification_inbox.organization_id) AND (m.sender_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (notification_inbox.user_id =
        CASE
            WHEN (t.low_user_id = m.sender_user_id) THEN t.high_user_id
            ELSE t.low_user_id
        END)))));


CREATE POLICY direct_message_read ON public.direct_messages FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.direct_threads t
  WHERE ((t.id = direct_messages.thread_id) AND (t.organization_id = direct_messages.organization_id)))));


CREATE POLICY direct_message_write ON public.direct_messages FOR INSERT WITH CHECK (((sender_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.direct_threads t
  WHERE ((t.id = direct_messages.thread_id) AND (t.organization_id = direct_messages.organization_id) AND (direct_messages.sequence <= t.last_sequence))))));


ALTER TABLE public.direct_messages ENABLE ROW LEVEL SECURITY;

CREATE POLICY direct_participants ON public.direct_threads USING (public.synbeat_direct_access(organization_id, low_user_id, high_user_id)) WITH CHECK (public.synbeat_direct_access(organization_id, low_user_id, high_user_id));


ALTER TABLE public.direct_read_cursors ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.direct_threads ENABLE ROW LEVEL SECURITY;

CREATE POLICY discussion_cursor_insert ON public.work_discussion_read_cursors FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.workflow_runs w
     JOIN public.team_rooms r ON ((r.id = w.room_id)))
  WHERE (w.id = work_discussion_read_cursors.workflow_id)))));


CREATE POLICY discussion_cursor_update ON public.work_discussion_read_cursors FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.workflow_runs w
     JOIN public.team_rooms r ON ((r.id = w.room_id)))
  WHERE (w.id = work_discussion_read_cursors.workflow_id)))));


CREATE POLICY discussion_insert ON public.work_discussion_messages FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (sender_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND (EXISTS ( SELECT 1
   FROM ((public.workflow_runs w
     JOIN public.workspaces s ON ((s.id = w.workspace_id)))
     JOIN public.team_rooms r ON ((r.id = w.room_id)))
  WHERE ((w.id = work_discussion_messages.workflow_id) AND (s.status = 'active'::text))))));


CREATE POLICY discussion_read ON public.work_discussion_messages FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM (public.workflow_runs w
     JOIN public.team_rooms r ON ((r.id = w.room_id)))
  WHERE (w.id = work_discussion_messages.workflow_id)))));


CREATE POLICY discussion_read ON public.work_discussion_read_cursors FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.workflow_runs w
     JOIN public.team_rooms r ON ((r.id = w.room_id)))
  WHERE (w.id = work_discussion_read_cursors.workflow_id)))));


CREATE POLICY environment_binding_requester ON public.execution_environment_bindings USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.execution_jobs j
  WHERE ((j.id = execution_environment_bindings.job_id) AND (j.organization_id = execution_environment_bindings.organization_id))))));


CREATE POLICY environment_fence_requester ON public.execution_workspace_fences USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.execution_environments e
  WHERE ((e.id = execution_workspace_fences.environment_id) AND (e.organization_id = execution_workspace_fences.organization_id))))));


CREATE POLICY environment_maintenance_owner ON public.execution_environment_bindings TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY environment_maintenance_owner ON public.execution_environments TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY environment_maintenance_owner ON public.execution_workspace_fences TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY environment_requester ON public.execution_environments USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.execution_jobs j
  WHERE ((j.id = execution_environments.job_id) AND (j.organization_id = execution_environments.organization_id))))));


CREATE POLICY execution_actor ON public.execution_attempts USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = execution_attempts.organization_id) AND (m.user_id = execution_attempts.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY execution_actor ON public.execution_dispatch USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = execution_dispatch.organization_id) AND (m.user_id = execution_dispatch.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY execution_actor ON public.execution_jobs USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = execution_jobs.organization_id) AND (m.user_id = execution_jobs.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY execution_actor ON public.execution_progress USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = execution_progress.organization_id) AND (m.user_id = execution_progress.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.execution_approvals ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_attempts ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_devices ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_dispatch ENABLE ROW LEVEL SECURITY;

CREATE POLICY execution_dispatch_owner ON public.execution_dispatch FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY execution_dispatch_owner ON public.execution_progress FOR SELECT TO CURRENT_USER USING (true);


ALTER TABLE public.execution_environment_bindings ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_environments ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_grants ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_jobs ENABLE ROW LEVEL SECURITY;

CREATE POLICY execution_maintenance_owner ON public.execution_attempts TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY execution_maintenance_owner ON public.execution_jobs TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY execution_model_request_actor ON public.execution_model_requests USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = execution_model_requests.organization_id) AND (m.user_id = execution_model_requests.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.execution_model_requests ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_policies ENABLE ROW LEVEL SECURITY;

CREATE POLICY execution_policy_insert ON public.execution_policies FOR INSERT WITH CHECK (public.synbeat_execution_policy_access(organization_id, workspace_id, true));


CREATE POLICY execution_policy_read ON public.execution_policies FOR SELECT USING (public.synbeat_execution_policy_access(organization_id, workspace_id, false));


CREATE POLICY execution_policy_service ON public.execution_policies FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY execution_policy_write ON public.execution_policies FOR UPDATE USING (public.synbeat_execution_policy_access(organization_id, workspace_id, true));


ALTER TABLE public.execution_progress ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_review_acknowledgements ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_schedule_calls ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_schedule_checks ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_schedule_runs ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_schedules ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_steering ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_tool_calls ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_tool_grants ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_working_copies ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_working_copy_files ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.execution_workspace_fences ENABLE ROW LEVEL SECURITY;

CREATE POLICY file_expiry_owner ON public.device_file_requests TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY grant_lookup_owner ON public.execution_grants TO CURRENT_USER USING (true);


CREATE POLICY hub_access_reader ON public.hub_event_outbox FOR SELECT USING (((kind = 'workspace.access.changed'::text) AND (room_id IS NULL) AND (job_id IS NULL) AND (workflow_id IS NULL) AND (approval_id IS NULL) AND (organization_id = current_setting('synbeat.organization_id'::text, true)) AND (audience_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = hub_event_outbox.organization_id) AND (m.user_id = hub_event_outbox.audience_user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.hub_event_clocks ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.hub_event_outbox ENABLE ROW LEVEL SECURITY;

CREATE POLICY hub_event_owner ON public.hub_event_clocks TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY hub_event_owner ON public.hub_event_outbox TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY hub_event_reader ON public.hub_event_outbox FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND ((audience_user_id IS NULL) OR (audience_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer)) AND
CASE
    WHEN (room_id IS NULL) THEN (EXISTS ( SELECT 1
       FROM public.workspaces w
      WHERE (w.id = hub_event_outbox.workspace_id)))
    ELSE public.synbeat_workspace_access(workspace_id, 'read'::text)
END AND ((room_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE (r.id = hub_event_outbox.room_id)))) AND ((workflow_id IS NULL) OR (EXISTS ( SELECT 1
   FROM (public.workflow_runs w
     JOIN public.team_rooms r ON ((r.id = w.room_id)))
  WHERE (w.id = hub_event_outbox.workflow_id)))) AND ((job_id IS NULL) OR (room_id IS NOT NULL) OR (EXISTS ( SELECT 1
   FROM public.execution_jobs j
  WHERE (j.id = hub_event_outbox.job_id)))) AND ((approval_id IS NULL) OR (EXISTS ( SELECT 1
   FROM public.execution_approvals a
  WHERE (a.id = hub_event_outbox.approval_id))))));


CREATE POLICY hub_event_room_owner ON public.team_rooms FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY hub_identity_reader ON public.hub_event_outbox FOR SELECT USING (((kind = 'team.avatar.updated'::text) AND (organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = hub_event_outbox.organization_id) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.knowledge_bases ENABLE ROW LEVEL SECURITY;

CREATE POLICY knowledge_document_owner ON public.knowledge_documents USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.knowledge_bases k
  WHERE ((k.id = knowledge_documents.kb_id) AND (k.organization_id = knowledge_documents.organization_id))))));


ALTER TABLE public.knowledge_documents ENABLE ROW LEVEL SECURITY;

CREATE POLICY knowledge_owner ON public.knowledge_bases USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = knowledge_bases.organization_id) AND (m.user_id = knowledge_bases.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.legacy_agent_memories ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.legacy_agent_memory_versions ENABLE ROW LEVEL SECURITY;

CREATE POLICY legacy_artifact_reader ON public.legacy_artifacts FOR SELECT USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = legacy_artifacts.organization_id) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text)))) AND ((user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) OR (EXISTS ( SELECT 1
   FROM public.legacy_work_records r
  WHERE ((r.organization_id = legacy_artifacts.organization_id) AND (r.source_table = legacy_artifacts.parent_table) AND (r.source_id = legacy_artifacts.parent_id)))))));


ALTER TABLE public.legacy_artifacts ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.legacy_blob_records ENABLE ROW LEVEL SECURITY;

CREATE POLICY legacy_context_message_reader ON public.legacy_context_messages FOR SELECT USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.legacy_context_runs r
  WHERE ((r.id = legacy_context_messages.run_id) AND (r.organization_id = legacy_context_messages.organization_id))))));


ALTER TABLE public.legacy_context_messages ENABLE ROW LEVEL SECURITY;

CREATE POLICY legacy_context_run_reader ON public.legacy_context_runs FOR SELECT USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.legacy_context_sessions s
  WHERE ((s.id = legacy_context_runs.session_id) AND (s.organization_id = legacy_context_runs.organization_id))))));


ALTER TABLE public.legacy_context_runs ENABLE ROW LEVEL SECURITY;

CREATE POLICY legacy_context_session_reader ON public.legacy_context_sessions FOR SELECT USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = legacy_context_sessions.organization_id) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text)))) AND (((source_scope = 'private'::text) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer)) OR ((source_scope = 'group'::text) AND (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE ((r.id = legacy_context_sessions.room_id) AND (r.organization_id = legacy_context_sessions.organization_id))))))));


ALTER TABLE public.legacy_context_sessions ENABLE ROW LEVEL SECURITY;

CREATE POLICY legacy_memory_reader ON public.legacy_agent_memories FOR SELECT USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = legacy_agent_memories.organization_id) AND (m.user_id = legacy_agent_memories.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY legacy_memory_reader ON public.legacy_agent_memory_versions FOR SELECT USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = legacy_agent_memory_versions.organization_id) AND (m.user_id = legacy_agent_memory_versions.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.legacy_security_history ENABLE ROW LEVEL SECURITY;

CREATE POLICY legacy_session_delete_own ON public.legacy_context_sessions FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (source_scope = 'private'::text) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = legacy_context_sessions.organization_id) AND (m.user_id = legacy_context_sessions.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.legacy_state_history ENABLE ROW LEVEL SECURITY;

CREATE POLICY legacy_state_reader ON public.legacy_state_history FOR SELECT USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = legacy_state_history.organization_id) AND (m.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (m.status = 'active'::text) AND (u.status = 'active'::text)))) AND ((user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) OR (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE ((r.id = legacy_state_history.room_id) AND (r.organization_id = legacy_state_history.organization_id)))))));


CREATE POLICY legacy_work_reader_self ON public.legacy_work_readers FOR SELECT USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = legacy_work_readers.organization_id) AND (m.user_id = legacy_work_readers.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text) AND ((NOT legacy_work_readers.requires_manager) OR (m.role = ANY (ARRAY['owner'::text, 'admin'::text])))))) AND (NOT (EXISTS ( SELECT 1
   FROM unnest(legacy_work_readers.room_ids) required(id)
  WHERE (NOT (EXISTS ( SELECT 1
           FROM public.team_rooms r
          WHERE ((r.id = required.id) AND (r.organization_id = legacy_work_readers.organization_id)))))))) AND (NOT (EXISTS ( SELECT 1
   FROM unnest(legacy_work_readers.manage_workspace_ids) required(id)
  WHERE (NOT public.synbeat_workspace_access(required.id, 'manage'::text)))))));


ALTER TABLE public.legacy_work_readers ENABLE ROW LEVEL SECURITY;

CREATE POLICY legacy_work_record_reader ON public.legacy_work_records FOR SELECT USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM public.legacy_work_readers r
  WHERE ((r.organization_id = legacy_work_records.organization_id) AND (r.source_table = legacy_work_records.source_table) AND (r.source_id = legacy_work_records.source_id))))));


ALTER TABLE public.legacy_work_records ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.llm_providers ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.memory_calls ENABLE ROW LEVEL SECURITY;

CREATE POLICY memory_insert ON public.workspace_memories FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.workspaces w
  WHERE ((w.organization_id = workspace_memories.organization_id) AND (w.id = workspace_memories.workspace_id) AND (w.status = 'active'::text) AND ((w.visibility = 'personal'::text) OR public.synbeat_workspace_access(w.id, 'manage'::text)))))));


CREATE POLICY memory_insert ON public.workspace_memory_versions FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.workspaces w
  WHERE ((w.organization_id = workspace_memory_versions.organization_id) AND (w.id = workspace_memory_versions.workspace_id) AND (w.status = 'active'::text) AND ((w.visibility = 'personal'::text) OR public.synbeat_workspace_access(w.id, 'manage'::text)))))));


CREATE POLICY memory_read ON public.workspace_memories FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.workspaces w
  WHERE ((w.organization_id = workspace_memories.organization_id) AND (w.id = workspace_memories.workspace_id))))));


CREATE POLICY memory_read ON public.workspace_memory_versions FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.workspaces w
  WHERE ((w.organization_id = workspace_memory_versions.organization_id) AND (w.id = workspace_memory_versions.workspace_id))))));


CREATE POLICY memory_update ON public.workspace_memories FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.workspaces w
  WHERE ((w.organization_id = workspace_memories.organization_id) AND (w.id = workspace_memories.workspace_id) AND (w.status = 'active'::text) AND ((w.visibility = 'personal'::text) OR public.synbeat_workspace_access(w.id, 'manage'::text)))))));


CREATE POLICY message_delete_only_deleted_session ON public.messages AS RESTRICTIVE FOR DELETE USING ((EXISTS ( SELECT 1
   FROM (public.runs r
     JOIN public.sessions s ON ((s.id = r.session_id)))
  WHERE ((r.id = messages.run_id) AND (s.deleted_at IS NOT NULL)))));


ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.mobile_device_presence ENABLE ROW LEVEL SECURITY;

CREATE POLICY model_delete ON public.llm_providers FOR DELETE USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM (public.users u
     JOIN public.memberships m ON ((m.user_id = u.id)))
  WHERE ((u.id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (u.status = 'active'::text) AND (m.organization_id = llm_providers.organization_id) AND (m.status = 'active'::text) AND ((llm_providers.user_id = u.id) OR ((llm_providers.user_id IS NULL) AND (m.role = ANY (ARRAY['owner'::text, 'admin'::text])))))))));


CREATE POLICY model_insert ON public.llm_providers FOR INSERT WITH CHECK (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM (public.users u
     JOIN public.memberships m ON ((m.user_id = u.id)))
  WHERE ((u.id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (u.status = 'active'::text) AND (m.organization_id = llm_providers.organization_id) AND (m.status = 'active'::text) AND ((llm_providers.user_id = u.id) OR ((llm_providers.user_id IS NULL) AND (m.role = ANY (ARRAY['owner'::text, 'admin'::text])))))))));


CREATE POLICY model_update ON public.llm_providers FOR UPDATE USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM (public.users u
     JOIN public.memberships m ON ((m.user_id = u.id)))
  WHERE ((u.id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (u.status = 'active'::text) AND (m.organization_id = llm_providers.organization_id) AND (m.status = 'active'::text) AND ((llm_providers.user_id = u.id) OR ((llm_providers.user_id IS NULL) AND (m.role = ANY (ARRAY['owner'::text, 'admin'::text]))))))))) WITH CHECK (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (EXISTS ( SELECT 1
   FROM (public.users u
     JOIN public.memberships m ON ((m.user_id = u.id)))
  WHERE ((u.id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (u.status = 'active'::text) AND (m.organization_id = llm_providers.organization_id) AND (m.status = 'active'::text) AND ((llm_providers.user_id = u.id) OR ((llm_providers.user_id IS NULL) AND (m.role = ANY (ARRAY['owner'::text, 'admin'::text])))))))));


ALTER TABLE public.model_usage ENABLE ROW LEVEL SECURITY;

CREATE POLICY model_visible ON public.llm_providers FOR SELECT USING ((EXISTS ( SELECT 1
   FROM ((public.users u
     JOIN public.memberships current_member ON ((current_member.user_id = u.id)))
     JOIN public.memberships funding_member ON ((funding_member.user_id = u.id)))
  WHERE ((u.id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (u.status = 'active'::text) AND (current_member.organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (current_member.status = 'active'::text) AND (funding_member.organization_id = llm_providers.organization_id) AND (funding_member.status = 'active'::text) AND (((llm_providers.organization_id = current_member.organization_id) AND ((llm_providers.user_id = u.id) OR (llm_providers.user_id IS NULL))) OR ((current_member.organization_id = ('personal-'::text || u.public_id)) AND (llm_providers.user_id IS NULL)))))));


CREATE POLICY native_migration_owner ON public.agent_runtime_bindings TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY native_migration_owner ON public.native_runtime_connections TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY native_owner ON public.agent_runtime_bindings USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = agent_runtime_bindings.organization_id) AND (m.user_id = agent_runtime_bindings.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY native_owner ON public.native_runtime_connections USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = native_runtime_connections.organization_id) AND (m.user_id = native_runtime_connections.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.native_runtime_configurations ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.native_runtime_connections ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.native_runtime_tasks ENABLE ROW LEVEL SECURITY;

CREATE POLICY native_task_migration_owner ON public.native_runtime_configurations TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY native_task_migration_owner ON public.native_runtime_tasks TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY native_task_owner ON public.native_runtime_configurations USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = native_runtime_configurations.organization_id) AND (m.user_id = native_runtime_configurations.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY native_task_owner ON public.native_runtime_tasks USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = native_runtime_tasks.organization_id) AND (m.user_id = native_runtime_tasks.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY notification_change_set_scope ON public.notification_inbox AS RESTRICTIVE USING (((change_set_id IS NULL) OR (EXISTS ( SELECT 1
   FROM (public.work_change_sets s
     JOIN public.workflow_runs w ON ((w.id = s.workflow_id)))
  WHERE ((s.id = notification_inbox.change_set_id) AND (s.organization_id = notification_inbox.organization_id) AND (w.room_id = notification_inbox.room_id))))));


CREATE POLICY notification_discussion_scope ON public.notification_inbox AS RESTRICTIVE USING (((discussion_message_id IS NULL) OR (EXISTS ( SELECT 1
   FROM (public.work_discussion_messages d
     JOIN public.workflow_runs w ON ((w.id = d.workflow_id)))
  WHERE ((d.id = notification_inbox.discussion_message_id) AND (d.organization_id = notification_inbox.organization_id) AND (w.room_id = notification_inbox.room_id))))));


ALTER TABLE public.notification_inbox ENABLE ROW LEVEL SECURITY;

CREATE POLICY notification_owner ON public.notification_inbox USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (((thread_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM public.direct_threads t
  WHERE ((t.id = notification_inbox.thread_id) AND (t.organization_id = notification_inbox.organization_id))))) OR ((room_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE ((r.id = notification_inbox.room_id) AND (r.organization_id = notification_inbox.organization_id))))))));


CREATE POLICY notification_recipient_owner ON public.workspace_members FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY notification_task_scope ON public.notification_inbox AS RESTRICTIVE USING (((task_node_id IS NULL) OR (EXISTS ( SELECT 1
   FROM (public.workflow_nodes n
     JOIN public.workflow_runs w ON ((w.id = n.workflow_id)))
  WHERE ((n.id = notification_inbox.task_node_id) AND (n.organization_id = notification_inbox.organization_id) AND (w.room_id = notification_inbox.room_id))))));


CREATE POLICY notification_trigger_owner ON public.notification_inbox TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY official_install_owner ON public.official_template_installs USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = official_template_installs.organization_id) AND (m.user_id = official_template_installs.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY official_model_member ON public.official_model_models FOR SELECT USING ((EXISTS ( SELECT 1
   FROM ((public.users u
     JOIN public.memberships m ON ((m.user_id = u.id)))
     JOIN public.memberships funding ON ((funding.user_id = u.id)))
  WHERE ((u.id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (u.status = 'active'::text) AND (m.status = 'active'::text) AND (m.organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (funding.organization_id = official_model_models.organization_id) AND (funding.status = 'active'::text) AND ((m.organization_id = funding.organization_id) OR (m.organization_id = ('personal-'::text || u.public_id)))))));


CREATE POLICY official_model_member ON public.official_model_settings FOR SELECT USING ((EXISTS ( SELECT 1
   FROM ((public.users u
     JOIN public.memberships m ON ((m.user_id = u.id)))
     JOIN public.memberships funding ON ((funding.user_id = u.id)))
  WHERE ((u.id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (u.status = 'active'::text) AND (m.status = 'active'::text) AND (m.organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (funding.organization_id = official_model_settings.organization_id) AND (funding.status = 'active'::text) AND ((m.organization_id = funding.organization_id) OR (m.organization_id = ('personal-'::text || u.public_id)))))));


ALTER TABLE public.official_model_models ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.official_model_settings ENABLE ROW LEVEL SECURITY;

CREATE POLICY official_service_owner ON public.official_model_models TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY official_service_owner ON public.official_model_settings TO CURRENT_USER USING (true) WITH CHECK (true);


ALTER TABLE public.official_template_installs ENABLE ROW LEVEL SECURITY;

CREATE POLICY payload_cleanup_owner ON public.device_file_payloads TO CURRENT_USER USING (true) WITH CHECK (true);


ALTER TABLE public.pipeline_definition_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.pipeline_definition_versions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.pipeline_definitions ENABLE ROW LEVEL SECURITY;

CREATE POLICY portable_skill_owner ON public.agent_portable_skill_bindings USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.agents a
  WHERE ((a.id = agent_portable_skill_bindings.agent_id) AND (a.user_id = agent_portable_skill_bindings.owner_user_id)))))) WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.agents a
  WHERE ((a.id = agent_portable_skill_bindings.agent_id) AND (a.user_id = agent_portable_skill_bindings.owner_user_id)))) AND ((NOT enabled) OR (EXISTS ( SELECT 1
   FROM (public.catalog_versions v
     JOIN public.catalog_items i ON ((i.id = v.item_id)))
  WHERE ((v.id = agent_portable_skill_bindings.version_id) AND (v.item_id = agent_portable_skill_bindings.item_id) AND (v.review_status = 'approved'::text) AND (v.review_revision = agent_portable_skill_bindings.review_revision) AND (i.grant_epoch = agent_portable_skill_bindings.catalog_epoch) AND (i.kind = 'skill'::text) AND (i.scope <> 'workspace'::text) AND (i.lifecycle_status = 'active'::text)))))));


CREATE POLICY private_control_owner ON public.execution_steering USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = execution_steering.organization_id) AND (m.user_id = execution_steering.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY private_control_owner ON public.session_context_checkpoints USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = session_context_checkpoints.organization_id) AND (m.user_id = session_context_checkpoints.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY private_owner ON public.agents USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = agents.organization_id) AND (m.user_id = agents.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY private_owner ON public.execution_review_acknowledgements USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = execution_review_acknowledgements.organization_id) AND (m.user_id = execution_review_acknowledgements.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY private_owner ON public.messages USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = messages.organization_id) AND (m.user_id = messages.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY private_owner ON public.runs USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = runs.organization_id) AND (m.user_id = runs.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY private_owner ON public.session_execution_settings USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = session_execution_settings.organization_id) AND (m.user_id = session_execution_settings.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY private_owner ON public.sessions USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = sessions.organization_id) AND (m.user_id = sessions.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY private_owner ON public.workspaces USING (((visibility = 'personal'::text) AND (organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = workspaces.organization_id) AND (m.user_id = workspaces.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY proposal_insert ON public.team_room_memory_proposals FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (created_by_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.team_rooms r
     JOIN public.workspaces w ON ((w.id = r.workspace_id)))
  WHERE ((r.id = team_room_memory_proposals.room_id) AND (r.organization_id = team_room_memory_proposals.organization_id) AND (w.status = 'active'::text) AND public.synbeat_workspace_access(w.id, 'write'::text))))));


CREATE POLICY proposal_read ON public.team_room_memory_proposals FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE ((r.id = team_room_memory_proposals.room_id) AND (r.organization_id = team_room_memory_proposals.organization_id))))));


CREATE POLICY proposal_update ON public.team_room_memory_proposals FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM (public.team_rooms r
     JOIN public.workspaces w ON ((w.id = r.workspace_id)))
  WHERE ((r.id = team_room_memory_proposals.room_id) AND (r.organization_id = team_room_memory_proposals.organization_id) AND (w.status = 'active'::text) AND public.synbeat_workspace_access(w.id, 'manage'::text))))));


CREATE POLICY relay_discovery_owner ON public.room_relay_calls FOR SELECT TO CURRENT_USER USING (true);


ALTER TABLE public.retired_agents ENABLE ROW LEVEL SECURITY;

CREATE POLICY retired_insert ON public.retired_agents FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.agents a
  WHERE ((a.id = retired_agents.agent_id) AND (a.deleted_at IS NOT NULL))))));


CREATE POLICY retired_read ON public.retired_agents FOR SELECT USING ((organization_id = current_setting('synbeat.organization_id'::text, true)));


CREATE POLICY room_agent_delete ON public.team_room_agents FOR DELETE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE ((r.id = team_room_agents.room_id) AND (r.organization_id = team_room_agents.organization_id) AND ((team_room_agents.owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) OR public.synbeat_workspace_access(r.workspace_id, 'manage'::text)))))));


CREATE POLICY room_agent_insert ON public.team_room_agents FOR INSERT WITH CHECK (((owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE ((r.id = team_room_agents.room_id) AND (r.organization_id = team_room_agents.organization_id) AND public.synbeat_workspace_access(r.workspace_id, 'write'::text))))));


ALTER TABLE public.room_agent_memories ENABLE ROW LEVEL SECURITY;

CREATE POLICY room_agent_memory_current_delete ON public.room_agent_memories FOR DELETE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.team_rooms r
     JOIN public.workspaces w ON ((w.id = r.workspace_id)))
  WHERE ((r.id = room_agent_memories.room_id) AND (w.status = 'active'::text) AND public.synbeat_workspace_access(w.id, 'write'::text))))));


CREATE POLICY room_agent_memory_current_insert ON public.room_agent_memories FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.team_room_agents a
     JOIN public.workspaces w ON ((w.id = a.workspace_id)))
  WHERE ((a.organization_id = room_agent_memories.organization_id) AND (a.room_id = room_agent_memories.room_id) AND (a.agent_id = room_agent_memories.agent_id) AND (a.workspace_id = room_agent_memories.workspace_id) AND (a.owner_user_id = room_agent_memories.owner_user_id) AND (a.grant_id = room_agent_memories.grant_id) AND (a.version = room_agent_memories.member_version) AND (a.status = 'active'::text) AND (w.status = 'active'::text) AND public.synbeat_workspace_access(w.id, 'write'::text))))));


CREATE POLICY room_agent_memory_current_read ON public.room_agent_memories FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM (((public.team_room_agents a
     JOIN public.workspace_members w ON (((w.organization_id = a.organization_id) AND (w.workspace_id = a.workspace_id) AND (w.user_id = a.owner_user_id))))
     JOIN public.memberships m ON (((m.organization_id = w.organization_id) AND (m.user_id = w.user_id))))
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((a.organization_id = room_agent_memories.organization_id) AND (a.room_id = room_agent_memories.room_id) AND (a.agent_id = room_agent_memories.agent_id) AND (a.owner_user_id = room_agent_memories.owner_user_id) AND (a.workspace_id = room_agent_memories.workspace_id) AND (a.grant_id = room_agent_memories.grant_id) AND (a.version = room_agent_memories.member_version) AND (a.status = 'active'::text) AND (w.status = 'active'::text) AND (w.role <> 'viewer'::text) AND (w.membership_version = m.access_version) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY room_agent_memory_owner_insert ON public.room_agent_memory_versions FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.room_agent_memories a
  WHERE ((a.organization_id = room_agent_memory_versions.organization_id) AND (a.room_id = room_agent_memory_versions.room_id) AND (a.agent_id = room_agent_memory_versions.agent_id) AND (a.owner_user_id = room_agent_memory_versions.owner_user_id) AND (a.grant_id = room_agent_memory_versions.grant_id) AND (a.member_version = room_agent_memory_versions.member_version) AND (a.memory_entries = room_agent_memory_versions.memory_entries))))));


CREATE POLICY room_agent_memory_owner_read ON public.room_agent_memory_versions FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = room_agent_memory_versions.organization_id) AND (m.user_id = room_agent_memory_versions.owner_user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


ALTER TABLE public.room_agent_memory_versions ENABLE ROW LEVEL SECURITY;

CREATE POLICY room_agent_no_legacy_insert ON public.team_room_agents AS RESTRICTIVE FOR INSERT WITH CHECK ((legacy_source IS NULL));


CREATE POLICY room_agent_owner_update ON public.team_room_agents FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.team_rooms r
     JOIN public.workspaces w ON ((w.id = r.workspace_id)))
  WHERE ((r.id = team_room_agents.room_id) AND (r.organization_id = team_room_agents.organization_id) AND (w.status = 'active'::text) AND public.synbeat_workspace_access(w.id, 'write'::text))))));


ALTER TABLE public.room_agent_skill_versions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.room_agent_skills ENABLE ROW LEVEL SECURITY;

CREATE POLICY room_child_read ON public.team_room_agents FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE ((r.id = team_room_agents.room_id) AND (r.organization_id = team_room_agents.organization_id))))));


CREATE POLICY room_child_read ON public.team_room_messages FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE ((r.id = team_room_messages.room_id) AND (r.organization_id = team_room_messages.organization_id))))));


CREATE POLICY room_cursor_owner ON public.team_room_read_cursors USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE ((r.id = team_room_read_cursors.room_id) AND (r.organization_id = team_room_read_cursors.organization_id))))));


CREATE POLICY room_execution_owner ON public.room_execution_settings USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND public.synbeat_workspace_access(workspace_id, 'write'::text))) WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND (EXISTS ( SELECT 1
   FROM public.team_room_agents a
  WHERE ((a.room_id = room_execution_settings.room_id) AND (a.agent_id = room_execution_settings.agent_id) AND (a.owner_user_id = room_execution_settings.owner_user_id) AND (a.workspace_id = room_execution_settings.workspace_id) AND (a.status = 'active'::text))))));


CREATE POLICY room_execution_read ON public.room_execution_settings FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id)));


ALTER TABLE public.room_execution_settings ENABLE ROW LEVEL SECURITY;

CREATE POLICY room_insert ON public.team_rooms FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'manage'::text) AND (created_by_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer)));


CREATE POLICY room_invitation_function_owner ON public.team_room_invitations TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY room_invitation_member_owner_insert ON public.workspace_members FOR INSERT TO CURRENT_USER WITH CHECK (true);


CREATE POLICY room_invitation_member_owner_update ON public.workspace_members FOR UPDATE TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY room_message_insert ON public.team_room_messages FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (sender_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.team_rooms r
     JOIN public.workspaces w ON (((w.id = r.workspace_id) AND (w.organization_id = r.organization_id))))
  WHERE ((r.id = team_room_messages.room_id) AND (r.organization_id = team_room_messages.organization_id) AND (w.status = 'active'::text) AND public.synbeat_workspace_access(w.id, 'write'::text) AND ((team_room_messages.team_action IS NULL) OR ((r.conversation_kind = 'agent_team'::text) AND (r.created_by_user_id = team_room_messages.sender_user_id) AND (r.steward_agent_id = team_room_messages.sender_agent_id)))))) AND ((sender_type = 'human'::text) OR (EXISTS ( SELECT 1
   FROM public.execution_jobs j
  WHERE ((j.id = team_room_messages.execution_job_id) AND (j.organization_id = team_room_messages.organization_id) AND (j.room_id = team_room_messages.room_id) AND (j.user_id = team_room_messages.sender_user_id) AND (j.agent_id = team_room_messages.sender_agent_id) AND (j.attempt = team_room_messages.execution_attempt) AND (j.lease_expires_at > clock_timestamp()) AND (((j.state = 'running'::text) AND ((team_room_messages.execution_state = ANY (ARRAY['completed'::text, 'failed'::text])) OR (team_room_messages.relay_intent IS NOT NULL) OR (team_room_messages.team_action IS NOT NULL))) OR ((j.state = 'cancel_requested'::text) AND (team_room_messages.execution_state = 'cancelled'::text)))))))));


CREATE POLICY room_message_no_legacy_insert ON public.team_room_messages AS RESTRICTIVE FOR INSERT WITH CHECK ((legacy_source IS NULL));


CREATE POLICY room_pin_delete ON public.team_room_pins FOR DELETE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM (public.team_rooms r
     JOIN public.workspaces w ON ((w.id = r.workspace_id)))
  WHERE ((r.id = team_room_pins.room_id) AND (w.status = 'active'::text) AND public.synbeat_workspace_access(w.id, 'manage'::text))))));


CREATE POLICY room_pin_insert ON public.team_room_pins FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (pinned_by_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.team_rooms r
     JOIN public.workspaces w ON ((w.id = r.workspace_id)))
  WHERE ((r.id = team_room_pins.room_id) AND (w.status = 'active'::text) AND public.synbeat_workspace_access(w.id, 'manage'::text))))));


CREATE POLICY room_pin_read ON public.team_room_pins FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE (r.id = team_room_pins.room_id)))));


CREATE POLICY room_read ON public.team_rooms FOR SELECT USING (((archive_deleted_at IS NULL) AND (organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id) AND ((conversation_kind = 'collaboration'::text) OR (created_by_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer))));


CREATE POLICY room_relay_actor ON public.room_relay_calls USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.execution_jobs j
  WHERE (j.id = room_relay_calls.source_job_id)))));


ALTER TABLE public.room_relay_calls ENABLE ROW LEVEL SECURITY;

CREATE POLICY room_review_control_owner ON public.execution_review_acknowledgements FOR INSERT TO CURRENT_USER WITH CHECK (true);


CREATE POLICY room_review_projection_owner ON public.execution_review_acknowledgements FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY room_skill_audit_insert ON public.room_agent_skill_versions FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.room_agent_memories a
  WHERE ((a.organization_id = room_agent_skill_versions.organization_id) AND (a.room_id = room_agent_skill_versions.room_id) AND (a.agent_id = room_agent_skill_versions.agent_id) AND (a.workspace_id = room_agent_skill_versions.workspace_id) AND (a.owner_user_id = room_agent_skill_versions.owner_user_id) AND (a.grant_id = room_agent_skill_versions.member_grant_id) AND (a.member_version = room_agent_skill_versions.member_version)))) AND (skill_grants = ( SELECT COALESCE(jsonb_agg(jsonb_build_object('binding_id', s.portable_binding_id, 'item_id', s.item_id, 'version_id', s.version_id, 'grant_id', s.portable_grant_id, 'revision', s.portable_revision) ORDER BY s.item_id), '[]'::jsonb) AS "coalesce"
   FROM public.room_agent_skills s
  WHERE ((s.organization_id = room_agent_skill_versions.organization_id) AND (s.room_id = room_agent_skill_versions.room_id) AND (s.agent_id = room_agent_skill_versions.agent_id))))));


CREATE POLICY room_skill_audit_read ON public.room_agent_skill_versions FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = room_agent_skill_versions.organization_id) AND (m.user_id = room_agent_skill_versions.owner_user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY room_skill_delete ON public.room_agent_skills FOR DELETE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.team_rooms r
     JOIN public.workspaces w ON ((w.id = r.workspace_id)))
  WHERE ((r.id = room_agent_skills.room_id) AND (w.status = 'active'::text) AND public.synbeat_workspace_access(w.id, 'write'::text))))));


CREATE POLICY room_skill_insert ON public.room_agent_skills FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (owner_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.team_room_agents a
     JOIN public.workspaces w ON ((w.id = a.workspace_id)))
  WHERE ((a.organization_id = room_agent_skills.organization_id) AND (a.room_id = room_agent_skills.room_id) AND (a.agent_id = room_agent_skills.agent_id) AND (a.workspace_id = room_agent_skills.workspace_id) AND (a.owner_user_id = room_agent_skills.owner_user_id) AND (a.grant_id = room_agent_skills.member_grant_id) AND (a.version = room_agent_skills.member_version) AND (a.status = 'active'::text) AND (w.status = 'active'::text) AND public.synbeat_workspace_access(w.id, 'write'::text)))) AND (EXISTS ( SELECT 1
   FROM ((public.agent_portable_skill_bindings b
     JOIN public.catalog_versions v ON ((v.id = b.version_id)))
     JOIN public.catalog_items i ON ((i.id = b.item_id)))
  WHERE ((b.id = room_agent_skills.portable_binding_id) AND (b.organization_id = room_agent_skills.organization_id) AND (b.owner_user_id = room_agent_skills.owner_user_id) AND (b.agent_id = room_agent_skills.agent_id) AND (b.item_id = room_agent_skills.item_id) AND (b.version_id = room_agent_skills.version_id) AND (b.grant_id = room_agent_skills.portable_grant_id) AND (b.revision = room_agent_skills.portable_revision) AND b.enabled AND (b.review_revision = room_agent_skills.review_revision) AND (b.catalog_epoch = room_agent_skills.catalog_epoch) AND (v.review_status = 'approved'::text) AND (v.review_revision = b.review_revision) AND (i.grant_epoch = b.catalog_epoch) AND (i.kind = 'skill'::text) AND (i.scope <> 'workspace'::text) AND (i.lifecycle_status = ANY (ARRAY['active'::text, 'unlisted'::text])) AND (v.version = room_agent_skills.version) AND (v.sha256 = room_agent_skills.sha256) AND (v.name = room_agent_skills.name))))));


CREATE POLICY room_skill_read ON public.room_agent_skills FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (EXISTS ( SELECT 1
   FROM (((public.team_room_agents a
     JOIN public.workspace_members w ON (((w.organization_id = a.organization_id) AND (w.workspace_id = a.workspace_id) AND (w.user_id = a.owner_user_id))))
     JOIN public.memberships m ON (((m.organization_id = w.organization_id) AND (m.user_id = w.user_id))))
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((a.organization_id = room_agent_skills.organization_id) AND (a.room_id = room_agent_skills.room_id) AND (a.agent_id = room_agent_skills.agent_id) AND (a.owner_user_id = room_agent_skills.owner_user_id) AND (a.workspace_id = room_agent_skills.workspace_id) AND (a.grant_id = room_agent_skills.member_grant_id) AND (a.version = room_agent_skills.member_version) AND (a.status = 'active'::text) AND (w.status = 'active'::text) AND (w.role <> 'viewer'::text) AND (w.membership_version = m.access_version) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY room_update ON public.team_rooms FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND ((conversation_kind = 'collaboration'::text) OR (created_by_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer))));


CREATE POLICY routine_owner ON public.agent_routine_runs USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = agent_routine_runs.organization_id) AND (m.user_id = agent_routine_runs.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY routine_owner ON public.agent_routines USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships m
     JOIN public.users u ON ((u.id = m.user_id)))
  WHERE ((m.organization_id = agent_routines.organization_id) AND (m.user_id = agent_routines.user_id) AND (m.status = 'active'::text) AND (u.status = 'active'::text))))));


CREATE POLICY routine_relay_lineage ON public.room_relay_calls FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY routine_service ON public.agent_routine_runs TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY routine_service ON public.agent_routines TO CURRENT_USER USING (true) WITH CHECK (true);


ALTER TABLE public.runs ENABLE ROW LEVEL SECURITY;

CREATE POLICY runs_no_legacy_insert ON public.runs AS RESTRICTIVE FOR INSERT WITH CHECK ((legacy_source IS NULL));


CREATE POLICY runs_no_legacy_update ON public.runs AS RESTRICTIVE FOR UPDATE USING ((legacy_source IS NULL)) WITH CHECK ((legacy_source IS NULL));


CREATE POLICY runtime_admin_owner ON public.runtime_alert_acknowledgements TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY runtime_admin_owner ON public.runtime_audit_events TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY runtime_admin_owner ON public.runtime_external_events TO CURRENT_USER USING (true) WITH CHECK (true);


ALTER TABLE public.runtime_alert_acknowledgements ENABLE ROW LEVEL SECURITY;

CREATE POLICY runtime_alert_admin_read ON public.runtime_alert_acknowledgements FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_runtime_admin()));


CREATE POLICY runtime_audit_admin_read ON public.runtime_audit_events FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_runtime_admin()));


ALTER TABLE public.runtime_audit_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY runtime_external_admin_read ON public.runtime_external_events FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_runtime_admin()));


ALTER TABLE public.runtime_external_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY runtime_inventory_owner ON public.agents FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY runtime_inventory_owner ON public.device_workspace_grants FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY runtime_inventory_owner ON public.execution_devices FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY runtime_source_review_owner ON public.execution_review_acknowledgements FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY schedule_actor ON public.execution_schedules USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships active_membership
     JOIN public.users active_user ON ((active_user.id = active_membership.user_id)))
  WHERE ((active_membership.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (active_membership.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (active_membership.status = 'active'::text) AND (active_user.status = 'active'::text))))));


CREATE POLICY schedule_call_actor ON public.execution_schedule_calls USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships active_membership
     JOIN public.users active_user ON ((active_user.id = active_membership.user_id)))
  WHERE ((active_membership.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (active_membership.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (active_membership.status = 'active'::text) AND (active_user.status = 'active'::text))))));


CREATE POLICY schedule_check_actor ON public.execution_schedule_checks USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships active_membership
     JOIN public.users active_user ON ((active_user.id = active_membership.user_id)))
  WHERE ((active_membership.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (active_membership.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (active_membership.status = 'active'::text) AND (active_user.status = 'active'::text))))));


CREATE POLICY schedule_check_owner ON public.execution_schedule_checks FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY schedule_discovery_owner ON public.execution_schedules FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY schedule_history_owner ON public.execution_schedule_runs FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY schedule_room_reader ON public.execution_schedules FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (room_id IS NOT NULL) AND public.synbeat_workspace_access(workspace_id, 'read'::text) AND (EXISTS ( SELECT 1
   FROM (public.memberships active_membership
     JOIN public.users active_user ON ((active_user.id = active_membership.user_id)))
  WHERE ((active_membership.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (active_membership.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (active_membership.status = 'active'::text) AND (active_user.status = 'active'::text))))));


CREATE POLICY schedule_run_actor ON public.execution_schedule_runs USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.memberships active_membership
     JOIN public.users active_user ON ((active_user.id = active_membership.user_id)))
  WHERE ((active_membership.organization_id = current_setting('synbeat.organization_id'::text, true)) AND (active_membership.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (active_membership.status = 'active'::text) AND (active_user.status = 'active'::text))))));


CREATE POLICY schedule_run_reader ON public.execution_schedule_runs FOR SELECT USING ((EXISTS ( SELECT 1
   FROM public.execution_schedules s
  WHERE (s.id = execution_schedule_runs.schedule_id))));


CREATE POLICY session_adoption_owner ON public.session_execution_settings FOR SELECT TO CURRENT_USER USING (true);


ALTER TABLE public.session_context_checkpoints ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.session_execution_settings ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.sessions ENABLE ROW LEVEL SECURITY;

CREATE POLICY shared_workspace_insert ON public.workspaces FOR INSERT WITH CHECK (((visibility = 'members'::text) AND (organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (id = current_setting('synbeat.workspace_id'::text, true)) AND (current_setting('synbeat.workspace_role'::text, true) = 'owner'::text)));


CREATE POLICY shared_workspace_read ON public.workspaces FOR SELECT USING (((visibility = 'members'::text) AND public.synbeat_workspace_access(id)));


CREATE POLICY shared_workspace_update ON public.workspaces FOR UPDATE USING (((visibility = 'members'::text) AND public.synbeat_workspace_access(id, 'manage'::text)));


CREATE POLICY space_memory_no_legacy_insert ON public.workspace_memory_versions AS RESTRICTIVE FOR INSERT WITH CHECK ((legacy_source IS NULL));


CREATE POLICY space_memory_no_legacy_update ON public.workspace_memory_versions AS RESTRICTIVE FOR UPDATE USING ((legacy_source IS NULL)) WITH CHECK ((legacy_source IS NULL));


ALTER TABLE public.team_contacts ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.team_management_calls ENABLE ROW LEVEL SECURITY;

CREATE POLICY team_management_insert ON public.team_management_calls FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.execution_jobs j
     JOIN public.team_rooms r ON ((r.id = j.room_id)))
  WHERE ((j.id = team_management_calls.job_id) AND (j.attempt = team_management_calls.attempt) AND (j.state = 'running'::text) AND (j.lease_expires_at > clock_timestamp()) AND (j.room_id = team_management_calls.room_id) AND (j.user_id = team_management_calls.user_id) AND (j.agent_owner_user_id = j.user_id) AND (r.conversation_kind = 'agent_team'::text) AND (r.created_by_user_id = j.user_id) AND (r.steward_agent_id = j.agent_id))))));


CREATE POLICY team_management_inspection_owner ON public.agents FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY team_management_inspection_owner ON public.team_room_agents FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY team_management_inspection_owner ON public.team_rooms FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY team_management_inspection_owner ON public.workspaces FOR SELECT TO CURRENT_USER USING (true);


CREATE POLICY team_management_read ON public.team_management_calls FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.team_rooms r
  WHERE (r.id = team_management_calls.room_id)))));


ALTER TABLE public.team_room_agents ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.team_room_invitations ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.team_room_memory_proposals ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.team_room_messages ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.team_room_pins ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.team_room_read_cursors ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.team_rooms ENABLE ROW LEVEL SECURITY;

CREATE POLICY tool_maintenance_owner ON public.execution_tool_calls TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY tool_maintenance_owner ON public.execution_tool_grants TO CURRENT_USER USING (true) WITH CHECK (true);


CREATE POLICY tool_requester ON public.execution_tool_calls USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.execution_jobs j
  WHERE ((j.id = execution_tool_calls.job_id) AND (j.organization_id = execution_tool_calls.organization_id))))));


CREATE POLICY tool_requester ON public.execution_tool_grants USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.execution_jobs j
  WHERE ((j.id = execution_tool_grants.job_id) AND (j.organization_id = execution_tool_grants.organization_id))))));


CREATE POLICY usage_draft_insert ON public.model_usage FOR INSERT WITH CHECK (((purpose = 'workflow_draft'::text) AND (organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (status = 'active'::text) AND (completed_at IS NULL) AND (result_hash IS NULL) AND (reported_model IS NULL) AND (input_tokens IS NULL) AND (output_tokens IS NULL) AND (cache_read_tokens IS NULL) AND (cache_write_tokens IS NULL) AND (EXISTS ( SELECT 1
   FROM (public.team_rooms r
     JOIN public.workspaces w ON ((w.id = r.workspace_id)))
  WHERE ((r.id = model_usage.room_id) AND (r.organization_id = model_usage.organization_id) AND (w.status = 'active'::text) AND public.synbeat_workspace_access(w.id, 'write'::text))))));


CREATE POLICY usage_insert ON public.model_usage FOR INSERT WITH CHECK (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (status = 'active'::text) AND (completed_at IS NULL) AND (input_tokens IS NULL) AND (output_tokens IS NULL) AND (cache_read_tokens IS NULL) AND (cache_write_tokens IS NULL) AND (EXISTS ( SELECT 1
   FROM (public.execution_grants g
     JOIN public.execution_jobs j ON (((j.id = g.job_id) AND (j.organization_id = g.organization_id) AND (j.user_id = g.user_id))))
  WHERE ((g.organization_id = model_usage.organization_id) AND (g.user_id = model_usage.user_id) AND (g.job_id = model_usage.job_id) AND (g.attempt = model_usage.attempt) AND (g.provider_id = model_usage.provider_id) AND (g.provider_version = model_usage.provider_version) AND (g.provider_organization_id = model_usage.funding_organization_id) AND (g.model = model_usage.model) AND (g.status = 'issued'::text) AND (g.expires_at > clock_timestamp()) AND (j.attempt = g.attempt) AND (j.state = 'running'::text) AND (j.lease_expires_at > clock_timestamp()) AND (j.agent_id = model_usage.agent_id) AND (NOT (j.room_id IS DISTINCT FROM model_usage.room_id)))))));


CREATE POLICY usage_no_legacy_insert ON public.model_usage AS RESTRICTIVE FOR INSERT WITH CHECK ((purpose <> 'legacy'::text));


CREATE POLICY usage_no_legacy_update ON public.model_usage AS RESTRICTIVE FOR UPDATE USING ((purpose <> 'legacy'::text)) WITH CHECK ((purpose <> 'legacy'::text));


CREATE POLICY usage_read ON public.model_usage FOR SELECT USING ((EXISTS ( SELECT 1
   FROM (public.users u
     JOIN public.memberships current_member ON ((current_member.user_id = u.id)))
  WHERE ((u.id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (u.status = 'active'::text) AND (current_member.organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (current_member.status = 'active'::text) AND (((model_usage.user_id = u.id) AND ((model_usage.organization_id = current_member.organization_id) OR ((current_member.organization_id = ('personal-'::text || u.public_id)) AND (EXISTS ( SELECT 1
           FROM public.memberships origin_member
          WHERE ((origin_member.organization_id = model_usage.organization_id) AND (origin_member.user_id = u.id) AND (origin_member.status = 'active'::text))))))) OR ((current_member.role = ANY (ARRAY['owner'::text, 'admin'::text])) AND ((model_usage.organization_id = current_member.organization_id) OR ((model_usage.funding = 'shared'::text) AND (model_usage.funding_organization_id = current_member.organization_id)))))))));


CREATE POLICY usage_service_owner ON public.model_usage TO CURRENT_USER USING (true) WITH CHECK (true);


ALTER TABLE public.work_assistant_delegations ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.work_change_set_files ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.work_change_sets ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.work_discussion_messages ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.work_discussion_read_cursors ENABLE ROW LEVEL SECURITY;

CREATE POLICY work_item_reader ON public.work_items FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'read'::text)));


CREATE POLICY work_item_update ON public.work_items FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND public.synbeat_workspace_access(workspace_id, 'write'::text)));


CREATE POLICY work_item_writer ON public.work_items FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND public.synbeat_workspace_access(workspace_id, 'write'::text)));


ALTER TABLE public.work_items ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.workflow_delivery_files ENABLE ROW LEVEL SECURITY;

CREATE POLICY workflow_delivery_insert ON public.workflow_delivery_files FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (((source_job_id IS NULL) AND public.synbeat_delegation_source_active(node_id, node_version)) OR ((source_job_id IS NOT NULL) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND (EXISTS ( SELECT 1
   FROM ((public.workflow_nodes n
     JOIN public.workflow_runs w ON ((w.id = n.workflow_id)))
     JOIN public.execution_jobs j ON ((j.id = workflow_delivery_files.source_job_id)))
  WHERE ((n.id = workflow_delivery_files.node_id) AND (n.user_id = workflow_delivery_files.user_id) AND (n.assignee_user_id IS NULL) AND (n.state = 'completed'::text) AND (n.version = (workflow_delivery_files.node_version + 1)) AND (w.state = 'running'::text) AND (j.state = 'completed'::text) AND (j.result_hash IS NOT NULL) AND (j.published_room_message_id IS NOT NULL) AND ((j.id = n.job_id) OR (EXISTS ( SELECT 1
           FROM public.room_relay_calls r
          WHERE ((r.child_job_id = j.id) AND (r.root_job_id = n.job_id))))) AND (EXISTS ( SELECT 1
           FROM jsonb_array_elements(j.delivery_files) f(value)
          WHERE (((f.value ->> 'ref'::text) = workflow_delivery_files.blob_ref) AND ((f.value ->> 'sha256'::text) = workflow_delivery_files.sha256) AND (((f.value ->> 'size'::text))::integer = workflow_delivery_files.size)))))))))));


CREATE POLICY workflow_delivery_read ON public.workflow_delivery_files FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'read'::text)));


CREATE POLICY workflow_discovery_owner ON public.workflow_runs FOR SELECT TO CURRENT_USER USING (true);


ALTER TABLE public.workflow_events ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.workflow_loop_turns ENABLE ROW LEVEL SECURITY;

CREATE POLICY workflow_node_update ON public.workflow_nodes FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND (NULLIF(current_setting('synbeat.user_id', true), '')::integer IN (user_id, assignee_user_id) OR public.synbeat_workspace_access(workspace_id, 'manage'::text))));


ALTER TABLE public.workflow_nodes ENABLE ROW LEVEL SECURITY;

CREATE POLICY workflow_reader ON public.workflow_events FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'read'::text)));


CREATE POLICY workflow_reader ON public.workflow_nodes FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'read'::text)));


CREATE POLICY workflow_reader ON public.workflow_runs FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'read'::text)));


CREATE POLICY workflow_review_reader ON public.workflow_reviews FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'read'::text)));


CREATE POLICY workflow_review_writer ON public.workflow_reviews FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (reviewer_user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND public.synbeat_workspace_access(workspace_id, 'write'::text)));


CREATE POLICY workflow_reviewer_update ON public.workflow_nodes FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND public.synbeat_workflow_reviewer(workflow_id, station_id, (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer)));


ALTER TABLE public.workflow_reviews ENABLE ROW LEVEL SECURITY;

CREATE POLICY workflow_run_update ON public.workflow_runs FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND ((user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) OR public.synbeat_workspace_access(workspace_id, 'manage'::text))));


ALTER TABLE public.workflow_runs ENABLE ROW LEVEL SECURITY;

CREATE POLICY workflow_turn_reader ON public.workflow_loop_turns FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'read'::text)));


CREATE POLICY workflow_turn_writer ON public.workflow_loop_turns FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'write'::text) AND (EXISTS ( SELECT 1
   FROM public.workflow_runs w
  WHERE ((w.id = workflow_loop_turns.workflow_id) AND (w.user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer))))));


CREATE POLICY workflow_writer ON public.workflow_events FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'write'::text)));


CREATE POLICY workflow_writer ON public.workflow_nodes FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'write'::text)));


CREATE POLICY workflow_writer ON public.workflow_runs FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND public.synbeat_workspace_access(workspace_id, 'write'::text)));


CREATE POLICY working_copy_insert ON public.execution_working_copies FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (status = 'preparing'::text) AND (EXISTS ( SELECT 1
   FROM (((public.execution_jobs j
     JOIN public.workflow_nodes n ON ((n.job_id = j.id)))
     JOIN public.workflow_runs w ON ((w.id = n.workflow_id)))
     JOIN public.room_execution_settings s ON (((s.room_id = j.room_id) AND (s.agent_id = j.agent_id))))
  WHERE ((j.id = execution_working_copies.job_id) AND (j.attempt = execution_working_copies.attempt) AND (j.state = ANY (ARRAY['leased'::text, 'running'::text])) AND (j.lease_expires_at > clock_timestamp()) AND (n.id = execution_working_copies.node_id) AND (n.state = 'running'::text) AND ((n.deadline_at IS NULL) OR (n.deadline_at > clock_timestamp())) AND (w.state = ANY (ARRAY['running'::text, 'paused'::text])) AND (NOT s.read_only) AND public.synbeat_workspace_access(j.workspace_id, 'write'::text))))));


CREATE POLICY working_copy_insert ON public.execution_working_copy_files FOR INSERT WITH CHECK (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM public.execution_working_copies b
  WHERE ((b.job_id = execution_working_copy_files.job_id) AND (b.attempt = execution_working_copy_files.attempt) AND (b.status = 'preparing'::text))))));


CREATE POLICY working_copy_read ON public.execution_working_copies FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.execution_jobs j
     JOIN public.team_rooms r ON ((r.id = j.room_id)))
  WHERE (j.id = execution_working_copies.job_id)))));


CREATE POLICY working_copy_read ON public.execution_working_copy_files FOR SELECT USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (EXISTS ( SELECT 1
   FROM (public.execution_jobs j
     JOIN public.team_rooms r ON ((r.id = j.room_id)))
  WHERE (j.id = execution_working_copy_files.job_id)))));


CREATE POLICY working_copy_update ON public.execution_working_copies FOR UPDATE USING (((organization_id = current_setting('synbeat.organization_id'::text, true)) AND (user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (status = 'preparing'::text))) WITH CHECK ((status = 'ready'::text));


CREATE POLICY workspace_member_read ON public.workspace_members FOR SELECT USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND ((user_id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) OR (workspace_id = NULLIF(current_setting('synbeat.workspace_id'::text, true), ''::text))) AND (EXISTS ( SELECT 1
   FROM (public.users u
     JOIN public.memberships m ON ((m.user_id = u.id)))
  WHERE ((u.id = (NULLIF(current_setting('synbeat.user_id'::text, true), ''::text))::integer) AND (u.status = 'active'::text) AND (m.organization_id = workspace_members.organization_id) AND (m.status = 'active'::text))))));


CREATE POLICY workspace_member_write ON public.workspace_members USING (((organization_id = NULLIF(current_setting('synbeat.organization_id'::text, true), ''::text)) AND (workspace_id = NULLIF(current_setting('synbeat.workspace_id'::text, true), ''::text)) AND (current_setting('synbeat.workspace_role'::text, true) = ANY (ARRAY['owner'::text, 'manager'::text]))));


ALTER TABLE public.workspace_members ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.workspace_memories ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.workspace_memory_versions ENABLE ROW LEVEL SECURITY;

ALTER TABLE public.workspaces ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON FUNCTION public.synbeat_ack_file_cleanup(target text, token uuid) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_acknowledge_runtime_alert(event bigint) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_admin_run_page(wanted_space text, wanted_user text, wanted_chat text, wanted_state text, skip_rows integer, from_time timestamp with time zone, until_time timestamp with time zone, target_chat text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_admit_official_model() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_admit_workflow_draft() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_agent_source_busy(target text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_agent_uses_native(target text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_announcement_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_announcement_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_audit_execution_policy() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_cancel_execution_approvals(org text, job text, try_number integer, receipt text, approval text, reason text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_capture_avatar_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_capture_direct_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_capture_execution_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_capture_hub_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_capture_membership_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_capture_pin_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_capture_released_workspace_files() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_capture_room_read_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_capture_workspace_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_catalog_actor(org text, publisher integer, visibility text, workspace text, moderate boolean) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_catalog_grant_transition() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_catalog_item_transition() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_catalog_review_transition() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_catalog_workspace(workspace text, manage boolean) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_change_set_environment_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_change_set_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_change_set_fence_busy(space text, except_id text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_change_set_files_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_change_set_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_change_set_notification() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_change_set_path_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_change_set_sealed() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_check_execution_policy(workspace text, agent text, claim boolean, native_runtime boolean) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_check_official_session_bindings() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_claim_environment_recovery(backend_key text, worker text, batch_size integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_claim_external_events(batch integer, consumer uuid) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_claim_file_cleanup(batch integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_close_execution_approvals() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_close_execution_tools() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_cloud_dispatch_scopes(batch_size integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_configure_official_model(provider text, picked_model text, expected_version integer, per_user integer, per_org integer, concurrency integer, per_task integer, allowed_models text[], max_output_tokens integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_contact_page(before_id bigint, amount integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_control_room_task(target_room text, target_job text, action text, expected_version integer, expected_attempt integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_create_work_item() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_delegation_delivery_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_delegation_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_delegation_inputs_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_delegation_session_active(session text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_delegation_source_active(node text, activation integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_delete_archived_room(target text, expected integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_device_catalog_immutable() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_direct_access(org text, lo integer, hi integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_direct_inbox_insert() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_discussion_notification() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_discussion_read_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_discussion_sequence() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_environment_transition(target text, receipt text, action text, backend text, reason text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_execution_authority_version() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_execution_busy(target_key text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_execution_files_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_execution_grant_actor(org text, job text, try_number integer, digest text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_execution_policy_access(org text, workspace text, write boolean) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_expire_execution_approvals(batch_size integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_extend_cloud_command() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_finish_external_event(delivery uuid, receipt uuid, success boolean) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_finish_model_usage(usage_id text, receipt text, final_status text, counts bigint[], upstream_model text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_finish_tool_call(job text, try_number integer, call_id text, receipt text, reply jsonb, reason text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_device_execution_selection() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_execution_target() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_managed_source() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_prepared_workflow() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_team_work_job() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_workflow_assignee() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_workflow_execution() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_workflow_iteration() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_workflow_loop_turn() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_workflow_node_data() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_workflow_review() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_workflow_review_completion() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_guard_workflow_review_deadline() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_has_mention(body text, username text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_idle_environment(target text, receipt text, until_time timestamp with time zone) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_keep_idle_environment(target text, receipt text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_lock_collaboration_users(targets integer[]) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_lock_execution_users(targets integer[]) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_lock_model_access(funding_organization text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_managed_source_busy(target text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_membership_epoch() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_notify_workspace_files(target text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_official_model_used() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_private_dispatch_scopes(batch_size integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_private_workspace_busy(space text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_publish_hub_events(batch_size integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_record_runtime_audit() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_recover_execution_leases(batch_size integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_recover_model_usage(batch_size integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_recover_native_tasks(batch integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_recover_tool_calls(batch_size integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_renew_execution_environment(job text, try_number integer, purpose_name text, prev_digest text, next_digest text, next_expiry timestamp with time zone) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_requeue_external_event(delivery uuid) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_reuse_environment(target text, receipt text, new_job text, new_attempt integer, new_digest text, boundary text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_review_notice_resolved() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_revoke_execution_tools(org text, job text, try_number integer, receipt text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_revoke_room_executions(target_room text, target_agent text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_revoke_room_invitations() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_room_avatar_members(target_room text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_room_inbox_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_room_invitation(action text, target text, reference text, combined boolean) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_room_member_portraits(target_room text, people text[], include_agents boolean) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_room_mention_insert() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_room_retry_source(target_room text, target_job text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_room_tasks(target_room text, target_job text, batch_size integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_room_workspace_unsettled(target_workspace text, except_job text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_runtime_admin() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_runtime_inventory(kind text, entry text, workspace text, batch integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_runtime_operations(kind text, entry text, wanted_workspace text, wanted_state text, batch integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_schedule_history(plan_id text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_schedule_scopes(batch_size integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_schedule_scopes(batch_size integer, cloud_available boolean) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_start_workflow_authorizations() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_stop_tool_attempt(job text, try_number integer, reason text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_supersede_queued_mentions(target_key text, keep_job text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_task_inbox_event() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_task_notification() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_team_delegation_active(delegation text, team text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_team_member_blocker(target text, team text, exclusive boolean) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_tool_grant_actor(org text, job text, try_number integer, digest text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_validate_schedule_suppression() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_work_item_archive_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_workflow_delivery_committed() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_workflow_inputs_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_workflow_job_deadline(job text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_workflow_reviewer(flow_id text, station_id text, actor integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_workflow_scopes(batch_size integer) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_working_copy_path_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_working_copy_publication_guard() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_working_copy_sealed() FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_workspace_access(target text, minimum_role text) FROM PUBLIC;


REVOKE ALL ON FUNCTION public.synbeat_workspace_fence_busy(resource text, mode text) FROM PUBLIC;

SET LOCAL check_function_bodies = on;
`
