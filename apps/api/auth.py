from __future__ import annotations

import os
import hashlib
import re
import secrets
import uuid
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any

import jwt
from jwt import PyJWKClient


class AuthError(Exception):
    def __init__(self, status: int, code: str, message: str | None = None):
        super().__init__(message or code)
        self.status = status
        self.code = code
        self.message = message or code


@dataclass(frozen=True)
class VerifiedHumanIdentity:
    provider: str
    issuer: str
    subject: str
    email: str
    email_verified: bool
    display_name: str
    avatar_url: str | None = None


@dataclass(frozen=True)
class CurrentUser:
    user_id: str
    email: str
    display_name: str
    provider: str
    provider_subject: str
    issuer: str
    email_verified: bool
    avatar_url: str | None = None
    onboarding_completed: bool = False
    preferences: dict[str, Any] | None = None

    def public_dict(self) -> dict[str, Any]:
        return {
            "userId": self.user_id,
            "email": self.email,
            "displayName": self.display_name,
            "provider": self.provider,
            "providerSubject": self.provider_subject,
            "issuer": self.issuer,
            "emailVerified": self.email_verified,
            "avatarUrl": self.avatar_url,
            "onboardingCompleted": self.onboarding_completed,
            "preferences": self.preferences or {},
        }

    def actor_dict(self) -> dict[str, Any]:
        return {
            "actorType": "human",
            "userId": self.user_id,
            "displayName": self.display_name,
            "email": self.email,
        }


class HumanAuthProvider:
    provider = "base"

    def verify_bearer(self, token: str) -> VerifiedHumanIdentity:
        raise NotImplementedError


def default_display_name_from_email(email: str) -> str:
    return email.split("@", 1)[0].strip() if email else ""


class Auth0Provider(HumanAuthProvider):
    provider = "auth0"

    def __init__(self) -> None:
        domain = os.environ.get("AUTH0_DOMAIN", "").strip().rstrip("/")
        issuer = os.environ.get("AUTH0_ISSUER", "").strip().rstrip("/")
        if not issuer and domain:
            issuer = f"https://{domain}/"
        if issuer and not issuer.endswith("/"):
            issuer = f"{issuer}/"
        audience = os.environ.get("AUTH0_AUDIENCE", "").strip()
        if not issuer or not audience:
            raise AuthError(500, "auth0_not_configured", "AUTH0_ISSUER/AUTH0_DOMAIN and AUTH0_AUDIENCE are required")
        self.issuer = issuer
        self.audience = audience
        self.algorithms = [alg.strip() for alg in os.environ.get("AUTH0_ALGORITHMS", "RS256").split(",") if alg.strip()]
        self.allowed_clients = {v.strip() for v in os.environ.get("AUTH0_ALLOWED_CLIENT_IDS", "").split(",") if v.strip()}
        jwks_url = os.environ.get("AUTH0_JWKS_URL", "").strip() or f"{issuer}.well-known/jwks.json"
        self.jwks = PyJWKClient(jwks_url)

    def verify_bearer(self, token: str) -> VerifiedHumanIdentity:
        try:
            header = jwt.get_unverified_header(token)
            if header.get("alg") not in self.algorithms:
                raise AuthError(401, "invalid_token_alg")
            signing_key = self.jwks.get_signing_key_from_jwt(token).key
            claims = jwt.decode(
                token,
                signing_key,
                algorithms=self.algorithms,
                audience=self.audience,
                issuer=self.issuer,
                options={"require": ["exp", "iat", "iss", "sub"]},
                leeway=30,
            )
        except AuthError:
            raise
        except Exception as exc:
            raise AuthError(401, "invalid_auth_token", str(exc)) from exc

        azp = claims.get("azp") or claims.get("client_id")
        if self.allowed_clients and azp not in self.allowed_clients:
            raise AuthError(401, "invalid_token_client")

        subject = str(claims.get("sub") or "")
        if not subject:
            raise AuthError(401, "missing_subject")
        email = str(claims.get("email") or claims.get("https://insync.dev/email") or "")
        display_name = (
            default_display_name_from_email(email)
            or str(claims.get("name") or claims.get("nickname") or claims.get("preferred_username") or "")
            or subject
        )
        return VerifiedHumanIdentity(
            provider=self.provider,
            issuer=self.issuer,
            subject=subject,
            email=email.lower(),
            email_verified=bool(claims.get("email_verified", False)),
            display_name=display_name,
            avatar_url=claims.get("picture"),
        )


class DevAuthProvider(HumanAuthProvider):
    provider = "dev"

    def verify_bearer(self, token: str) -> VerifiedHumanIdentity:
        demo_auth_enabled = os.environ.get("INSYNC_ENABLE_DEMO_AUTH", "false").lower() == "true"
        if not demo_auth_enabled and (os.environ.get("ENVIRONMENT") == "production" or os.environ.get("NODE_ENV") == "production"):
            raise AuthError(500, "dev_auth_disabled")
        if not (
            demo_auth_enabled
            or os.environ.get("INSYNC_ENABLE_DEV_AUTH", "false").lower() == "true"
            or os.environ.get("AUTH_PROVIDER") == "dev"
        ):
            raise AuthError(500, "dev_auth_not_enabled")
        raw = token.removeprefix("dev:")
        subject = raw or os.environ.get("INSYNC_DEMO_USER_ID", "demo-user")
        email = os.environ.get("INSYNC_DEMO_USER_EMAIL", f"{subject}@local.insync")
        # Same rule as Auth0Provider: display_name is derived from the token's
        # own identity claim (there subject/claims from the JWT, here the
        # subject baked into the token by the client), never out-of-band data.
        # INSYNC_DEMO_USER_NAME is a deploy-wide override, same category as
        # AUTH0_ALLOWED_CLIENT_IDS above — not a per-request/per-user hack.
        display_name = os.environ.get("INSYNC_DEMO_USER_NAME") or f"Demo User {subject[-4:].upper()}"
        return VerifiedHumanIdentity(
            provider=self.provider,
            issuer="dev://insync",
            subject=subject,
            email=email.lower(),
            email_verified=True,
            display_name=display_name,
        )


class AuthService:
    DEMO_TOKEN_PREFIX = "insync_demo_"
    DEMO_SESSION_LIFETIME = timedelta(days=30)

    def __init__(self, database: Any):
        self.db = database
        provider_name = os.environ.get("AUTH_PROVIDER", "dev").lower()
        self.provider_name = provider_name
        self.provider: HumanAuthProvider = Auth0Provider() if provider_name == "auth0" else DevAuthProvider()
        self.demo_provider = DevAuthProvider()

    @staticmethod
    def extract_bearer(headers: Any) -> str:
        auth_header = headers.get("Authorization", "")
        if auth_header.startswith("Bearer "):
            return auth_header.split(" ", 1)[1].strip()
        return ""

    def authenticate_bearer(self, token: str) -> CurrentUser:
        if not token:
            raise AuthError(401, "unauthorized")
        if token.startswith(self.DEMO_TOKEN_PREFIX):
            return self._authenticate_demo_session(token)
        if token.startswith("dev:") and os.environ.get("ENVIRONMENT", "").lower() == "production":
            raise AuthError(401, "invalid_auth_token")
        if token.startswith("dev:") and os.environ.get("INSYNC_ENABLE_DEMO_AUTH", "false").lower() == "true":
            identity = self.demo_provider.verify_bearer(token)
            return self._upsert_current_user(identity)
        identity = self.provider.verify_bearer(token)
        return self._upsert_current_user(identity)

    def issue_demo_session(self) -> dict[str, str]:
        bearer = f"{self.DEMO_TOKEN_PREFIX}{secrets.token_urlsafe(32)}"
        token_hash = hashlib.sha256(bearer.encode("utf-8")).hexdigest()
        subject = secrets.token_hex(16)
        identity = self._demo_identity(subject)
        user = self._upsert_current_user(identity)
        now = datetime.now(timezone.utc)
        expires_at = (now + self.DEMO_SESSION_LIFETIME).isoformat()
        self.db.put_connector_record(
            f"DEMO_SESSION#{token_hash}", "METADATA", {
                "recordType": "demo_session",
                "tokenHash": token_hash,
                "subject": subject,
                "userId": user.user_id,
                "status": "active",
                "createdAt": now.isoformat(),
                "expiresAt": expires_at,
            },
        )
        return {"token": bearer}

    def _authenticate_demo_session(self, bearer: str) -> CurrentUser:
        if not re.fullmatch(r"insync_demo_[A-Za-z0-9_-]{43}", bearer):
            raise AuthError(401, "invalid_demo_session")
        token_hash = hashlib.sha256(bearer.encode("utf-8")).hexdigest()
        record = self.db.get_connector_record(f"DEMO_SESSION#{token_hash}", "METADATA")
        if not record or record.get("recordType") != "demo_session" or not secrets.compare_digest(
            str(record.get("tokenHash", "")), token_hash
        ) or record.get("status") != "active" or record.get("revokedAt"):
            raise AuthError(401, "invalid_demo_session")
        try:
            expires_at = datetime.fromisoformat(record["expiresAt"])
            subject = record["subject"]
            user_id = record["userId"]
        except (KeyError, TypeError, ValueError) as exc:
            raise AuthError(401, "invalid_demo_session") from exc
        if (
            expires_at.tzinfo is None
            or expires_at <= datetime.now(timezone.utc)
            or not isinstance(subject, str) or not subject
            or not isinstance(user_id, str) or not user_id
        ):
            raise AuthError(401, "invalid_demo_session")
        user = self.db.get_user(user_id)
        if not user or user.get("userId") != user_id or user.get("status") != "active":
            raise AuthError(401, "invalid_demo_session")
        return CurrentUser(
            user_id=user_id,
            email=str(user.get("primaryEmail") or ""),
            display_name=str(user.get("displayName") or ""),
            provider="demo",
            provider_subject=subject,
            issuer="demo://insync",
            email_verified=bool(user.get("emailVerified", False)),
            avatar_url=user.get("avatarUrl"),
            onboarding_completed=bool(user.get("onboardingCompleted", False)),
            preferences=user.get("preferences") if isinstance(user.get("preferences"), dict) else {},
        )

    @staticmethod
    def _demo_identity(subject: str) -> VerifiedHumanIdentity:
        return VerifiedHumanIdentity(
            provider="demo",
            issuer="demo://insync",
            subject=subject,
            email=f"demo-{subject}@local.insync",
            email_verified=False,
            display_name=f"Demo User {subject[-4:].upper()}",
        )

    def authenticate_headers(self, headers: Any) -> CurrentUser:
        return self.authenticate_bearer(self.extract_bearer(headers))

    def _upsert_current_user(self, identity: VerifiedHumanIdentity) -> CurrentUser:
        now = datetime.now(timezone.utc).isoformat()
        existing = self.db.get_user_by_provider_subject(identity.provider, identity.issuer, identity.subject)
        user_id = existing.get("userId") if existing else f"usr-{uuid.uuid4().hex[:16]}"
        existing_preferences = existing.get("preferences") if existing and isinstance(existing.get("preferences"), dict) else {}
        stored_display_name = str(existing.get("displayName") or "").strip() if existing else ""
        display_name = stored_display_name if existing and existing.get("profileDisplayNameSet") else (identity.display_name or identity.email or identity.subject)
        user = {
            "userId": user_id,
            "primaryEmail": identity.email,
            "displayName": display_name,
            "avatarUrl": identity.avatar_url,
            "emailVerified": identity.email_verified,
            "status": "active",
            "createdAt": existing.get("createdAt") if existing else now,
            "updatedAt": now,
            "lastSeenAt": now,
            "onboardingCompleted": bool(existing.get("onboardingCompleted", False)) if existing else False,
            "profileDisplayNameSet": bool(existing.get("profileDisplayNameSet", False)) if existing else False,
            "preferences": existing_preferences,
        }
        self.db.upsert_user(user)
        self.db.link_user_identity({
            "provider": identity.provider,
            "issuer": identity.issuer,
            "subject": identity.subject,
            "userId": user_id,
            "emailAtLinkTime": identity.email,
            "linkedAt": existing.get("linkedAt") if existing else now,
            "lastSeenAt": now,
        })
        return CurrentUser(
            user_id=user_id,
            email=identity.email,
            display_name=display_name,
            provider=identity.provider,
            provider_subject=identity.subject,
            issuer=identity.issuer,
            email_verified=identity.email_verified,
            avatar_url=identity.avatar_url,
            onboarding_completed=bool(user.get("onboardingCompleted", False)),
            preferences=existing_preferences,
        )

    def update_current_user_profile(
        self,
        current_user: CurrentUser,
        display_name: str,
        preferences: dict[str, Any],
    ) -> CurrentUser:
        fallback_name = current_user.email or current_user.display_name or current_user.user_id
        clean_name = " ".join(str(display_name or "").strip().split()) or fallback_name
        if len(clean_name) > 80:
            raise AuthError(400, "display_name_too_long", "Display name must be 80 characters or fewer")

        allowed_default_views = {"rich_text", "markdown"}
        allowed_email_digests = {"none", "daily", "weekly"}
        normalized_preferences = {
            "defaultDocumentView": preferences.get("defaultDocumentView", "rich_text"),
            "agentSuggestionMode": preferences.get("agentSuggestionMode", "review_first"),
            "emailDigest": preferences.get("emailDigest", "none"),
        }
        if normalized_preferences["defaultDocumentView"] not in allowed_default_views:
            raise AuthError(400, "invalid_default_document_view")
        if normalized_preferences["agentSuggestionMode"] not in {"review_first", "comments_only"}:
            raise AuthError(400, "invalid_agent_suggestion_mode")
        if normalized_preferences["emailDigest"] not in allowed_email_digests:
            raise AuthError(400, "invalid_email_digest")

        updates = {
            "displayName": clean_name,
            "preferences": normalized_preferences,
            "onboardingCompleted": True,
            "profileDisplayNameSet": True,
            "updatedAt": datetime.now(timezone.utc).isoformat(),
        }
        self.db.update_user(current_user.user_id, updates)
        return CurrentUser(
            user_id=current_user.user_id,
            email=current_user.email,
            display_name=clean_name,
            provider=current_user.provider,
            provider_subject=current_user.provider_subject,
            issuer=current_user.issuer,
            email_verified=current_user.email_verified,
            avatar_url=current_user.avatar_url,
            onboarding_completed=True,
            preferences=normalized_preferences,
        )
