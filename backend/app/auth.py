"""Přihlášení přes Google (OIDC) — aktivní jen s vyplněnými GOOGLE_* v .env."""
import logging

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse

from . import config

log = logging.getLogger(__name__)

router = APIRouter()

_oauth = None
if config.AUTH_ENABLED:
    from authlib.integrations.starlette_client import OAuth

    _oauth = OAuth()
    _oauth.register(
        "google",
        client_id=config.GOOGLE_CLIENT_ID,
        client_secret=config.GOOGLE_CLIENT_SECRET,
        server_metadata_url="https://accounts.google.com/.well-known/openid-configuration",
        client_kwargs={"scope": "openid email profile"},
    )


def require_user(request: Request) -> dict | None:
    """Dependency pro chráněné endpointy — 401 bez platné session."""
    if not config.AUTH_ENABLED:
        return None
    user = request.session.get("user")
    if not user:
        raise HTTPException(status_code=401, detail="Přihlášení vyžadováno")
    return user


@router.get("/api/me")
def me(request: Request):
    if not config.AUTH_ENABLED:
        return {"auth_required": False, "user": None}
    return {"auth_required": True, "user": request.session.get("user")}


@router.get("/auth/login")
async def login(request: Request):
    if not config.AUTH_ENABLED:
        return RedirectResponse("/")
    redirect_uri = f"{config.BASE_URL}/auth/callback"
    return await _oauth.google.authorize_redirect(request, redirect_uri)


@router.get("/auth/callback")
async def callback(request: Request):
    if not config.AUTH_ENABLED:
        return RedirectResponse("/")
    from authlib.integrations.starlette_client import OAuthError

    try:
        token = await _oauth.google.authorize_access_token(request)
    except OAuthError as exc:
        log.warning("OAuth přihlášení selhalo: %s", exc)
        return HTMLResponse(
            f"<p>Přihlášení selhalo: {exc.error}</p><a href='/'>Zpět</a>",
            status_code=400,
        )

    info = token.get("userinfo") or {}
    email = (info.get("email") or "").lower()

    if not info.get("email_verified") or not email:
        return HTMLResponse(
            "<p>Google účet nemá ověřený e-mail.</p><a href='/'>Zpět</a>",
            status_code=403,
        )
    if email not in config.ALLOWED_EMAILS:
        log.warning("Odmítnut nepovolený účet: %s", email)
        return HTMLResponse(
            f"<p>Účet <b>{email}</b> nemá do aplikace přístup.</p><a href='/'>Zpět</a>",
            status_code=403,
        )

    request.session["user"] = {
        "email": email,
        "name": info.get("name") or email,
        "picture": info.get("picture"),
    }
    log.info("Přihlášen: %s", email)
    return RedirectResponse("/")


@router.get("/auth/logout")
def logout(request: Request):
    request.session.pop("user", None)
    return RedirectResponse("/")
