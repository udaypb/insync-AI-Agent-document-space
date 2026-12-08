"""Real HTTP consent/scope denials; mocked CRDT gateway checks no denied writes."""
import base64
import copy
import hashlib
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[3]
sys.path[:0] = [str(ROOT / 'apps/api'), str(ROOT / 'packages/py_shared')]
import main
from auth import AuthService
from connector_auth import ConnectorService
from db import JsonDatabaseAdapter
from oauth import OAuthService
from insync_shared.demo_documents import DemoDocument


class ConnectorDirectEditHttpTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tempdir.cleanup)
        self.env = patch.dict(os.environ, {'AUTH_PROVIDER': 'auth0', 'ENVIRONMENT': 'production',
            'AUTH0_DOMAIN': 'example.auth0.com', 'AUTH0_AUDIENCE': 'https://api.example.test',
            'INSYNC_METADATA_STORE': 'local', 'MCP_PAIRING_SERVICE_TOKEN': 'test-service-secret'})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.db = JsonDatabaseAdapter(str(Path(self.tempdir.name) / 'state.json'))
        self.connector = ConnectorService(self.db)
        self.oauth = OAuthService(self.connector, base_url='https://api.example.test',
            resource_url='https://mcp.example.test/mcp', web_url='https://app.example.test')
        for key, value in [('db', self.db), ('auth_svc', AuthService(self.db)),
                           ('connector_svc', self.connector), ('oauth_svc', self.oauth)]:
            dependency = patch.object(main, key, value)
            dependency.start()
            self.addCleanup(dependency.stop)
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), main.ApiHandler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.close_server)
        self.owner_token, self.owner = self.human()
        self.other_token, self.other = self.human()
        self.db.data['workspaces'] = [{'workspaceId': 'ws', 'ownerId': self.owner},
                                      {'workspaceId': 'foreign', 'ownerId': self.other}]
        self.db.data['documents'] = [DemoDocument('ws', 'doc', 'Title', 'now', 'now', '# Baseline'),
                                     DemoDocument('foreign', 'private', 'Private', 'now', 'now', '# Private')]
        self.gateway = patch.object(main, '_post_json', return_value=(200, {'markdown': '# Changed', 'markdownHash': 'changed'}))
        self.gateway_mock = self.gateway.start()
        self.addCleanup(self.gateway.stop)

    def close_server(self):
        self.server.shutdown()
        self.thread.join(2)
        self.server.server_close()

    def request(self, path, token=None, body=None, method='POST', service=False, context=None, session='session-1'):
        headers = {'Content-Type': 'application/json'}
        if token:
            headers['Authorization'] = f'Bearer {token}'
        if service:
            headers.update({'x-insync-service-token': 'test-service-secret', 'x-insync-mcp-session-id': session})
        if context:
            headers['x-insync-context-id'] = context
        request = urllib.request.Request(f'http://127.0.0.1:{self.server.server_port}{path}',
            method=method, headers=headers, data=json.dumps(body or {}).encode() if method != 'GET' else None)
        try:
            with urllib.request.urlopen(request, timeout=5) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as error:
            return error.code, json.loads(error.read())

    def human(self):
        status, body = self.request('/api/auth/demo-session')
        self.assertEqual(status, 201)
        token = body['token']
        return token, self.request('/api/auth/me', token, method='GET')[1]['user']['userId']

    def oauth_token(self, write=True):
        verifier = 'v' * 64
        client = self.oauth.register_client({'client_name': 'QA client', 'redirect_uris': ['https://client.test/callback']})
        scope = 'documents:list documents:request_access documents:read documents:comment documents:propose_edit' + (' documents:write' if write else '')
        request_id = self.oauth.begin_authorize(client_id=client['client_id'], redirect_uri='https://client.test/callback',
            code_challenge=base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b'=').decode(),
            code_challenge_method='S256', scope=scope, state='state', response_type='code', resource='https://mcp.example.test/mcp')
        status, body = self.request('/oauth/approve', self.owner_token, {'requestId': request_id,
            'workspaceId': 'ws', 'decision': 'approve', 'confirmedDirectEdit': True})
        self.assertEqual(status, 200, body)
        code = urllib.parse.parse_qs(urllib.parse.urlsplit(body['redirectUrl']).query)['code'][0]
        status, body = self.request('/oauth/token', body={'grant_type': 'authorization_code', 'code': code,
            'code_verifier': verifier, 'client_id': client['client_id'], 'redirect_uri': 'https://client.test/callback'})
        self.assertEqual(status, 200, body)
        token = body['access_token']
        return token, self.oauth.validate_access_token(token)

    def grant(self, connection, confirmed=True, token=None, node='doc', capability='edit'):
        return self.request('/api/connector/v1/grants', token or self.owner_token, {
            'connectionId': connection['connectionId'], 'nodeType': 'document', 'nodeId': node,
            'capability': capability, 'confirmDirectEdit': confirmed})

    def context(self, token, write=True):
        scopes = ['documents:read'] + (['documents:write'] if write else [])
        status, body = self.request('/api/connector/v1/documents/doc/connect', token,
            {'requestedScopes': scopes}, service=True)
        self.assertEqual(status, 201, body)
        return body['context']['contextId']

    def edit(self, token, context, **kwargs):
        return self.request('/api/documents/doc/agent-rewrite', token,
            {'baseMarkdownHash': 'baseline', 'nextMarkdown': '# Changed'}, context=context, **kwargs)

    def test_unconfirmed_and_foreign_grants_leave_records_unchanged(self):
        _, connection = self.oauth_token()
        before = copy.deepcopy(self.db.data)
        self.assertEqual(self.grant(connection, confirmed=False)[0], 400)
        self.assertEqual(self.db.data, before)
        self.assertEqual(self.grant(connection, token=self.other_token)[0], 403)
        self.assertEqual(self.grant(connection, node='private')[0], 404)
        self.assertEqual(self.db.data, before)
        self.gateway_mock.assert_not_called()

    def test_default_oauth_and_read_context_cannot_write(self):
        token, connection = self.oauth_token(write=False)
        self.assertNotIn('documents:write', connection['scopes'])
        self.assertEqual(self.grant(connection)[0], 201)
        context = self.context(token, write=False)
        before = copy.deepcopy(self.db.data.get('audit_logs'))
        self.assertEqual(self.edit(token, context, service=True)[0], 403)
        self.assertEqual(self.db.data.get('audit_logs'), before)
        self.gateway_mock.assert_not_called()

    def test_transport_context_and_cross_connection_cannot_be_spoofed(self):
        token, connection = self.oauth_token()
        self.assertEqual(self.grant(connection)[0], 201)
        context = self.context(token)
        before = copy.deepcopy(self.db.data.get('audit_logs'))
        self.assertEqual(self.edit(token, context)[0], 403)
        self.assertEqual(self.edit(token, context, service=True, session='other-session')[0], 403)
        other_token, _ = self.oauth_token()
        self.assertEqual(self.edit(other_token, context, service=True)[0], 403)
        self.assertEqual(self.db.data.get('audit_logs'), before)
        self.gateway_mock.assert_not_called()

    def test_downgrade_and_revoke_recheck_existing_context(self):
        token, connection = self.oauth_token()
        status, body = self.grant(connection)
        self.assertEqual(status, 201, body)
        grant_id = body['grant']['grantId']
        context = self.context(token)
        status, body = self.request(f'/api/connector/v1/grants/{grant_id}', self.owner_token,
            {'capability': 'read'}, method='PATCH')
        self.assertEqual(status, 200, body)
        before = copy.deepcopy(self.db.data.get('audit_logs'))
        self.assertEqual(self.edit(token, context, service=True)[0], 403)
        self.assertEqual(self.db.data.get('audit_logs'), before)
        self.assertEqual(self.request(f'/api/connector/v1/grants/{grant_id}/revoke', self.owner_token)[0], 200)
        before = copy.deepcopy(self.db.data.get('audit_logs'))
        self.assertEqual(self.edit(token, context, service=True)[0], 403)
        self.assertEqual(self.db.data.get('audit_logs'), before)
        self.gateway_mock.assert_not_called()

    def test_stale_hash_conflict_is_preserved_without_success_audit(self):
        token, connection = self.oauth_token()
        self.assertEqual(self.grant(connection)[0], 201)
        context = self.context(token)
        self.gateway_mock.return_value = (409, {'error': 'base_markdown_hash_mismatch'})
        before = copy.deepcopy(self.db.data.get('audit_logs'))
        status, body = self.edit(token, context, service=True)
        self.assertEqual((status, body['error']), (409, 'base_markdown_hash_mismatch'))
        self.assertEqual(self.gateway_mock.call_args.args[1]['baseMarkdownHash'], 'baseline')
        self.assertEqual(self.db.data.get('audit_logs'), before)

    def test_successful_rewrite_records_verified_agent_and_exact_diff(self):
        token, connection = self.oauth_token()
        self.assertEqual(self.grant(connection)[0], 201)
        context = self.context(token)
        self.gateway_mock.return_value = (200, {'projection': {
            'markdown': '# Changed', 'markdownHash': 'changed',
            'auditDiff': [
                {'operation': 'delete', 'value': '# Baseline\n', 'oldIndex': 0},
                {'operation': 'insert', 'value': '# Changed\n', 'newIndex': 0},
            ],
        }})
        status, _ = self.edit(token, context, service=True)
        self.assertEqual(status, 200)
        audit = [row for row in self.db.get_audit_logs('doc') if row.get('eventType') == 'mcp.direct_write']
        self.assertEqual(len(audit), 1)
        self.assertEqual(audit[0]['actor']['actorType'], 'agent')
        self.assertEqual(audit[0]['diffDetail'], 'complete')
        self.assertEqual([part['operation'] for part in audit[0]['diff']], ['delete', 'insert'])

    def test_append_and_stable_block_edit_record_separate_operation_diffs(self):
        token, connection = self.oauth_token()
        self.assertEqual(self.grant(connection)[0], 201)
        context = self.context(token)
        self.gateway_mock.return_value = (200, {'auditDiff': [{'operation': 'insert', 'value': '## New\n', 'newIndex': 1}]})
        status, _ = self.request('/api/documents/doc/agent-blocks', token,
            {'nextMarkdown': '## New'}, service=True, context=context)
        self.assertEqual(status, 200)
        with patch.object(main, '_put_json', return_value=(200, {
            'auditDiff': [
                {'operation': 'delete', 'value': 'Old\n', 'oldIndex': 1},
                {'operation': 'insert', 'value': 'New\n', 'newIndex': 1},
            ],
        })):
            status, _ = self.request('/api/documents/doc/agent-blocks/by-id/block-1/edit', token,
                {'nextMarkdown': 'New', 'expectedFingerprint': 'sha256:old'}, service=True, context=context)
        self.assertEqual(status, 200)
        rows = [row for row in self.db.get_audit_logs('doc') if row.get('eventType') == 'mcp.direct_write']
        self.assertEqual({row['payload']['operation'] for row in rows}, {'append_block', 'edit_block'})
        self.assertEqual([row['diffDetail'] for row in rows], ['complete', 'complete'])
        self.assertEqual(sum(len(row['diff']) for row in rows), 3)

    def test_write_oauth_requires_boolean_confirmation_before_code_issuance(self):
        client = self.oauth.register_client({'client_name': 'Consent test', 'redirect_uris': ['https://client.test/callback']})
        request_id = self.oauth.begin_authorize(client_id=client['client_id'], redirect_uri='https://client.test/callback',
            code_challenge='x' * 43, code_challenge_method='S256', scope='documents:read documents:write',
            state='state', response_type='code', resource='https://mcp.example.test/mcp')
        before = copy.deepcopy(self.db.data)
        for flag in (None, False, 'true', 1):
            status, body = self.request('/oauth/approve', self.owner_token, {'requestId': request_id,
                'workspaceId': 'ws', 'decision': 'approve', 'confirmedDirectEdit': flag})
            self.assertEqual((status, body['error']), (400, 'direct_edit_confirmation_required'))
            self.assertEqual(self.db.data, before)

    def test_omitted_approval_scopes_cannot_bypass_write_confirmation(self):
        token, connection = self.oauth_token()
        status, body = self.request('/api/connector/v1/access-requests', token,
            {'documentId': 'doc', 'requestedScopes': ['documents:read', 'documents:write']}, service=True)
        self.assertEqual(status, 202, body)
        request_id = body['accessRequest']['requestId']
        before = copy.deepcopy(self.db.data)
        status, body = self.request(f'/api/connector/v1/access-requests/{request_id}/approve', self.owner_token)
        self.assertEqual((status, body['error']), (400, 'direct_edit_confirmation_required'))
        self.assertEqual(self.db.data, before)
        self.gateway_mock.assert_not_called()

    def test_write_grant_does_not_upgrade_default_context_or_unconfirmed_update(self):
        token, connection = self.oauth_token()
        status, body = self.grant(connection)
        self.assertEqual(status, 201, body)
        grant_id = body['grant']['grantId']
        status, body = self.request('/api/connector/v1/documents/doc/connect', token, {}, service=True)
        self.assertEqual(status, 201, body)
        self.assertNotIn('documents:write', body['context']['scopes'])
        self.assertEqual(self.edit(token, body['context']['contextId'], service=True)[0], 403)
        before = copy.deepcopy(self.db.data)
        status, body = self.request(f'/api/connector/v1/grants/{grant_id}', self.owner_token,
            {'capability': 'edit'}, method='PATCH')
        self.assertEqual((status, body['error']), (400, 'direct_edit_confirmation_required'))
        self.assertEqual(self.db.data, before)
        self.gateway_mock.assert_not_called()
