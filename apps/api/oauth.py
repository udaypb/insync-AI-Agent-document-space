"""
OAuth 2.1 Authorization Code + PKCE implementation for Insync MCP.

Flow:
  1. Agent client hits MCP → 401 + WWW-Authenticate → discovers /.well-known/oauth-protected-resource
  2. Agent discovers /.well-known/oauth-authorization-server → finds /oauth/authorize + /oauth/token
  3. Agent generates code_verifier + code_challenge (S256)
  4. Agent opens browser → GET /oauth/authorize → human sees consent page → approves
  5. Auth server redirects to redirect_uri?code=...
  6. Agent POSTs /oauth/token with code + code_verifier → gets access_token + refresh_token
  7. Agent uses access_token as Bearer for all MCP and API calls

Tokens:
  - Access token:  insync_at_{urlsafe}  — 1h TTL, opaque, stored as SHA-256 hash
  - Refresh token: insync_rt_{urlsafe}  — 30d TTL, rotating, stored as SHA-256 hash
  - Authorization code: single-use, 5m TTL, PKCE-bound
"""
from __future__ import annotations

import base64
import hashlib
import secrets
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any
from urllib.parse import urlencode, urlparse

from connector_auth import (
    DEFAULT_CLIENT_NAME, ConnectorError, ConnectorService, iso, parse_time,
    readable_client_label, token_hash,
)


# ── Constants ─────────────────────────────────────────────────────────────────

ACCESS_TOKEN_TTL_SECONDS = 3600          # 1 hour
REFRESH_TOKEN_TTL_DAYS = 30
AUTH_CODE_TTL_SECONDS = 300              # 5 minutes

DEFAULT_SCOPES = [
    "documents:list",
    "documents:request_access",
    "documents:read",
    "documents:comment",
    "documents:propose_edit",
]

SUPPORTED_SCOPES = [*DEFAULT_SCOPES, "documents:write"]

def _now() -> datetime:
    return datetime.now(timezone.utc)


class OAuthError(Exception):
    def __init__(self, error: str, description: str, status: int = 400):
        super().__init__(description)
        self.error = error
        self.description = description
        self.status = status


# ── OAuthService ──────────────────────────────────────────────────────────────

class OAuthService:
    """
    Handles authorization code issuance, token exchange, refresh, and revocation.
    All state persisted via connector_service (DynamoDB or local JSON).
    """

    def __init__(
        self,
        connector_service: ConnectorService,
        base_url: str,
        resource_url: str,
        web_url: str,
    ):
        self.svc = connector_service
        self.base_url = base_url.rstrip("/")
        self.resource_url = resource_url.rstrip("/")
        self.web_url = web_url.rstrip("/")

    # ── Discovery documents ───────────────────────────────────────────────────

    def protected_resource_metadata(self) -> dict[str, Any]:
        return {
            "resource": self.resource_url,
            "authorization_servers": [self.base_url],
            "bearer_methods_supported": ["header"],
            "resource_documentation": f"{self.base_url}/docs",
        }

    def authorization_server_metadata(self) -> dict[str, Any]:
        return {
            "issuer": self.base_url,
            "authorization_endpoint": f"{self.base_url}/oauth/authorize",
            "token_endpoint": f"{self.base_url}/oauth/token",
            "revocation_endpoint": f"{self.base_url}/oauth/revoke",
            "registration_endpoint": f"{self.base_url}/oauth/register",
            "response_types_supported": ["code"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none"],
            "scopes_supported": SUPPORTED_SCOPES,
            "service_documentation": f"{self.base_url}/docs",
        }

    def register_client(self, payload: dict[str, Any]) -> dict[str, Any]:
        redirect_uris = payload.get("redirect_uris")
        if not isinstance(redirect_uris, list) or not redirect_uris:
            raise OAuthError("invalid_client_metadata", "redirect_uris is required")
        normalized = []
        for value in redirect_uris:
            if not isinstance(value, str):
                raise OAuthError("invalid_redirect_uri", "redirect URI must be a string")
            parsed = urlparse(value)
            is_local_http = parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}
            if parsed.fragment or not parsed.netloc or not (parsed.scheme == "https" or is_local_http):
                raise OAuthError("invalid_redirect_uri", "redirect URI must use HTTPS or localhost HTTP")
            normalized.append(value)
        client_id = f"insync_client_{secrets.token_urlsafe(18)}"
        record = {
            "clientId": client_id,
            "clientName": (readable_client_label(payload.get("client_name"), client_id) or DEFAULT_CLIENT_NAME)[:80],
            "redirectUris": normalized,
            "tokenEndpointAuthMethod": "none",
            "status": "active",
            "createdAt": iso(_now()),
        }
        self.svc._put("oauth_client", client_id, record)
        return {
            "client_id": client_id,
            "client_name": record["clientName"],
            "redirect_uris": normalized,
            "token_endpoint_auth_method": "none",
            "grant_types": ["authorization_code", "refresh_token"],
            "response_types": ["code"],
        }

    def client_display_name(self, client_id: str) -> str:
        client = self.svc._get("oauth_client", client_id) or {}
        label = readable_client_label(client.get("clientName"), client_id)
        return (label or DEFAULT_CLIENT_NAME)[:80]

    # ── Authorization endpoint ────────────────────────────────────────────────

    def begin_authorize(
        self,
        client_id: str,
        redirect_uri: str,
        code_challenge: str,
        code_challenge_method: str,
        scope: str,
        state: str | None,
        response_type: str,
        resource: str,
    ) -> str:
        """
        Validate the authorization request and return an opaque request_id that
        the consent page will submit when the human approves.
        """
        client = self.svc._get("oauth_client", client_id)
        if not client or client.get("status") != "active":
            raise OAuthError("unauthorized_client", "client_id is not registered")
        if response_type != "code":
            raise OAuthError("unsupported_response_type", "response_type must be code")
        if not redirect_uri:
            raise OAuthError("invalid_request", "redirect_uri is required")
        if redirect_uri not in set(client.get("redirectUris", [])):
            raise OAuthError("invalid_request", "redirect_uri does not match client registration")
        if not code_challenge:
            raise OAuthError("invalid_request", "code_challenge is required (PKCE S256)")
        if code_challenge_method != "S256":
            raise OAuthError("invalid_request", "code_challenge_method must be S256")
        requested_scopes = set(scope.split()) if scope else set(DEFAULT_SCOPES)
        if not requested_scopes or not requested_scopes.issubset(set(SUPPORTED_SCOPES)):
            raise OAuthError("invalid_scope", "one or more requested scopes are unsupported")
        normalized_resource = resource.rstrip("/")
        if normalized_resource != self.resource_url:
            raise OAuthError("invalid_target", "resource does not match the Insync MCP server")

        request_id = f"oreq-{uuid.uuid4().hex[:16]}"
        now = _now()
        record = {
            "requestId": request_id,
            "clientId": client_id,
            "redirectUri": redirect_uri,
            "codeChallengeHash": token_hash(code_challenge),
            "codeChallengeMethod": code_challenge_method,
            "scope": " ".join(sorted(requested_scopes)),
            "resource": normalized_resource,
            "state": state or "",
            "status": "pending",
            "createdAt": iso(now),
            "expiresAt": iso(now + timedelta(seconds=AUTH_CODE_TTL_SECONDS)),
        }
        self.svc._put("oauth_request", request_id, record)
        return request_id

    def authorization_redirect(self, request_id: str) -> str:
        return f"{self.web_url}/oauth/consent?{urlencode({'requestId': request_id})}"

    def approve_request(
        self,
        request_id: str,
        human_user_id: str,
        workspace_id: str,
        decision: str,
        confirmed_direct_edit: bool = False,
    ) -> tuple[str, str | None]:
        """
        Human approves or denies the authorization request.
        Returns (redirect_url, error_or_none).
        On approval: creates a single-use auth code, redirects with ?code=...
        On denial: redirects with ?error=access_denied
        """
        record = self.svc._get("oauth_request", request_id)
        if not record:
            raise OAuthError("invalid_request", "Authorization request not found", 404)
        if record.get("status") != "pending":
            raise OAuthError("invalid_request", "Authorization request already used")
        expires_at = parse_time(record.get("expiresAt"))
        if expires_at and expires_at <= _now():
            raise OAuthError("invalid_request", "Authorization request expired")

        redirect_uri = record["redirectUri"]
        state = record.get("state", "")

        if decision == "deny":
            self.svc._update("oauth_request", request_id, {"status": "denied"})
            params = {"error": "access_denied"}
            if state:
                params["state"] = state
            return f"{redirect_uri}?{urlencode(params)}", None

        owned_workspace_ids = {
            workspace.get("workspaceId")
            for workspace in self.svc.db.get_workspaces(owner_id=human_user_id)
        }
        if not workspace_id or (
            workspace_id not in owned_workspace_ids and workspace_id != human_user_id
        ):
            raise OAuthError("access_denied", "workspace approval is not permitted", 403)

        if "documents:write" in record["scope"].split() and confirmed_direct_edit is not True:
            raise OAuthError("direct_edit_confirmation_required", "Confirm direct editing before approving this connection", 400)

        # Issue authorization code
        code = f"insync_code_{secrets.token_urlsafe(32)}"
        now = _now()
        self.svc._put("oauth_code", request_id, {
            "requestId": request_id,
            "codeHash": token_hash(code),
            "clientId": record["clientId"],
            "redirectUri": redirect_uri,
            "codeChallengeHash": record["codeChallengeHash"],
            "codeChallengeMethod": record.get("codeChallengeMethod", "S256"),
            "scope": record["scope"],
            "humanUserId": human_user_id,
            "workspaceId": workspace_id,
            "resource": record["resource"],
            "status": "issued",
            "issuedAt": iso(now),
            "expiresAt": iso(now + timedelta(seconds=AUTH_CODE_TTL_SECONDS)),
        })
        self.svc._update("oauth_request", request_id, {"status": "approved"})

        params = {"code": code}
        if state:
            params["state"] = state
        return f"{redirect_uri}?{urlencode(params)}", None

    # ── Token endpoint ────────────────────────────────────────────────────────

    def exchange_code(
        self,
        code: str,
        code_verifier: str,
        client_id: str,
        redirect_uri: str,
    ) -> dict[str, Any]:
        """Exchange authorization code for access + refresh tokens."""
        # Find the code record by scanning (code is hashed)
        code_hash = token_hash(code)
        candidates = self.svc._find("oauth_code", codeHash=code_hash, status="issued")
        if not candidates:
            raise OAuthError("invalid_grant", "Authorization code not found or already used", 400)
        record = candidates[0]

        if record.get("clientId") != client_id:
            raise OAuthError("invalid_grant", "client_id mismatch", 400)
        if record.get("redirectUri") != redirect_uri:
            raise OAuthError("invalid_grant", "redirect_uri mismatch", 400)

        expires_at = parse_time(record.get("expiresAt"))
        if expires_at and expires_at <= _now():
            raise OAuthError("invalid_grant", "Authorization code expired", 400)

        # Verify PKCE
        challenge_hash = record.get("codeChallengeHash", "")
        method = record.get("codeChallengeMethod", "S256")
        computed_challenge = base64.urlsafe_b64encode(
            hashlib.sha256(code_verifier.encode()).digest()
        ).rstrip(b"=").decode()
        if not secrets.compare_digest(token_hash(computed_challenge), challenge_hash):
            raise OAuthError("invalid_grant", "PKCE verification failed", 400)

        # Mark code consumed (single-use)
        self.svc._update("oauth_code", record["requestId"], {"status": "consumed"})

        human_user_id = record["humanUserId"]
        workspace_id = record["workspaceId"]
        scopes = record.get("scope", " ".join(DEFAULT_SCOPES)).split()
        client_name = self.client_display_name(client_id)

        # Find or create AgentConnection for this client
        existing = self.svc._find(
            "connection",
            oauthClientId=client_id,
            ownerUserId=human_user_id,
            workspaceId=workspace_id,
            status="active",
        )
        if existing:
            connection = existing[0]
            if not set(scopes).issubset(set(connection.get("scopes") or [])):
                raise OAuthError(
                    "invalid_scope",
                    "Requested scopes exceed the existing connection scopes",
                )
            connection_id = connection["connectionId"]
            if connection.get("agentName") == client_id:
                connection = self.svc._update("connection", connection_id, {"agentName": client_name})
        else:
            connection_id = f"conn-{uuid.uuid4().hex[:12]}"
            now = _now()
            connection = {
                "connectionId": connection_id,
                "workspaceId": workspace_id,
                "oauthClientId": client_id,
                "ownerUserId": human_user_id,
                "agentId": client_id,
                "agentName": client_name,
                "provider": "oauth",
                "externalSubject": human_user_id,
                "scopes": sorted(scopes),
                "status": "active",
                "createdAt": iso(now),
                "expiresAt": iso(now + timedelta(days=90)),
                "accessTokenHash": "",  # credentials stored separately
            }
            self.svc._put("connection", connection_id, connection)
            self.svc._audit("connector.token_created", "human", human_user_id, connectionId=connection_id)

        self.svc.ensure_default_profile(connection)

        return self._issue_tokens(
            connection_id, scopes, human_user_id, record["resource"]
        )

    def refresh(self, refresh_token: str) -> dict[str, Any]:
        """Rotate refresh token and issue new access token."""
        rt_hash = token_hash(refresh_token)
        candidates = self.svc._find("oauth_credential", refreshTokenHash=rt_hash, status="active")
        if not candidates:
            raise OAuthError("invalid_grant", "Refresh token not found or revoked", 400)
        credential = candidates[0]

        if parse_time(credential.get("expiresAt")) <= _now():
            self.svc._update("oauth_credential", credential["credentialId"], {"status": "expired"})
            raise OAuthError("invalid_grant", "Refresh token expired", 400)

        # Consume old credential (rotation)
        self.svc._update("oauth_credential", credential["credentialId"], {
            "status": "rotated",
            "rotatedAt": iso(_now()),
        })

        connection = self.svc._get("connection", credential["connectionId"])
        if not connection or connection.get("status") != "active":
            raise OAuthError("invalid_grant", "Connection revoked", 400)
        if self.svc._expired(connection):
            raise OAuthError("invalid_grant", "Connection expired", 400)

        scopes = credential.get("scopes", DEFAULT_SCOPES)
        return self._issue_tokens(
            credential["connectionId"],
            scopes,
            connection["ownerUserId"],
            credential["resource"],
        )

    def revoke(self, token: str) -> None:
        """Revoke an access or refresh token (RFC 7009)."""
        t_hash = token_hash(token)
        # Try access token
        candidates = self.svc._find("oauth_credential", accessTokenHash=t_hash, status="active")
        if candidates:
            self.svc._update("oauth_credential", candidates[0]["credentialId"], {
                "status": "revoked", "revokedAt": iso(_now()),
            })
            return
        # Try refresh token
        candidates = self.svc._find("oauth_credential", refreshTokenHash=t_hash, status="active")
        if candidates:
            self.svc._update("oauth_credential", candidates[0]["credentialId"], {
                "status": "revoked", "revokedAt": iso(_now()),
            })

    def validate_access_token(self, token: str) -> dict[str, Any]:
        """
        Validate an access token and return the associated connection.
        Called by /api/connector/v1/session (ConnectorApi.validateSession).
        """
        # Connector tokens (insync_conn_*) issued by create_connection use the old path
        if token.startswith("insync_conn_"):
            return self.svc.authenticate(token)

        # OAuth access tokens (insync_at_*)
        t_hash = token_hash(token)
        candidates = self.svc._find("oauth_credential", accessTokenHash=t_hash, status="active")
        if not candidates:
            raise ConnectorError(401, "connector_invalid_token")
        credential = candidates[0]
        if str(credential.get("resource") or "").rstrip("/") != self.resource_url:
            raise ConnectorError(401, "connector_invalid_audience")
        if parse_time(credential.get("accessTokenExpiresAt")) <= _now():
            raise ConnectorError(403, "authorization_expired")
        connection = self.svc._get("connection", credential["connectionId"])
        if not connection or connection.get("status") != "active":
            raise ConnectorError(403, "connection_revoked")
        if self.svc._expired(connection):
            raise ConnectorError(403, "authorization_expired")
        return {
            **connection,
            "scopes": sorted(
                set(credential.get("scopes") or []) & set(connection.get("scopes") or [])
            ),
        }

    # ── Internal ──────────────────────────────────────────────────────────────

    def _issue_tokens(
        self,
        connection_id: str,
        scopes: list[str],
        human_user_id: str,
        resource: str,
    ) -> dict[str, Any]:
        access_token = f"insync_at_{secrets.token_urlsafe(32)}"
        refresh_token = f"insync_rt_{secrets.token_urlsafe(32)}"
        now = _now()
        credential_id = f"cred-{uuid.uuid4().hex[:12]}"

        self.svc._put("oauth_credential", credential_id, {
            "credentialId": credential_id,
            "connectionId": connection_id,
            "humanOwnerUserId": human_user_id,
            "resource": resource,
            "accessTokenHash": token_hash(access_token),
            "refreshTokenHash": token_hash(refresh_token),
            "scopes": scopes,
            "status": "active",
            "issuedAt": iso(now),
            "accessTokenExpiresAt": iso(now + timedelta(seconds=ACCESS_TOKEN_TTL_SECONDS)),
            "expiresAt": iso(now + timedelta(days=REFRESH_TOKEN_TTL_DAYS)),
        })

        return {
            "access_token": access_token,
            "token_type": "Bearer",
            "expires_in": ACCESS_TOKEN_TTL_SECONDS,
            "refresh_token": refresh_token,
            "scope": " ".join(scopes),
        }
