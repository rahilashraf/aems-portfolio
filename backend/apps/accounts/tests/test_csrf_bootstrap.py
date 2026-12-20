"""CSRF bootstrap token (R1b): ``GET /auth/csrf/`` returns Django's masked token in its body.

Some browsers (WebKit) expose a cookie to ``document.cookie`` only some time after the response
that set it, so a client that read the cookie back at once sent no ``X-CSRFToken`` header and got
"CSRF token missing." The body now carries the token from ``get_token()``: a masked form of the
cookie secret, accepted by the unchanged double-submit check. These tests pin that the token is
valid only together with its cookie, that every other CSRF rule still applies, and that the
response carries nothing else of value and is never cached or logged.
"""

import logging
import re
from typing import Any

import pytest
from django.middleware.csrf import CSRF_SECRET_LENGTH
from django.test import Client

from apps.accounts.models import AuthSession, RevokeReason, User

from .conftest import CSRF_URL, LOGOUT_URL, REFRESH_COOKIE, REFRESH_URL, Session

ORIGIN = "http://testserver"
TOKEN = re.compile(r"^[A-Za-z0-9]{64}$")


def _bootstrap(client: Client) -> tuple[str, str]:
    """(token from the body, cookie secret) for one GET /auth/csrf/."""
    response = client.get(CSRF_URL)
    assert response.status_code == 200
    return response.json()["csrf_token"], client.cookies["csrftoken"].value


def _refresh(session: Session, token: str | None, **extra: Any) -> Any:
    headers: dict[str, Any] = {"HTTP_ORIGIN": ORIGIN, **extra}
    if token is not None:
        headers["HTTP_X_CSRFTOKEN"] = token
    return session.client.post(REFRESH_URL, **headers)


@pytest.mark.django_db
class TestCsrfBootstrapToken:
    def test_returns_a_masked_token_for_the_cookie_it_sets(self) -> None:
        client = Client(enforce_csrf_checks=True)
        response = client.get(CSRF_URL)

        assert response.status_code == 200
        body = response.json()
        assert set(body) == {"detail", "csrf_token"}  # nothing else, no auth token
        token = body["csrf_token"]
        secret = response.cookies["csrftoken"].value
        assert TOKEN.match(token)
        # Masked (Django's get_token), never the cookie secret itself.
        assert len(secret) == CSRF_SECRET_LENGTH
        assert token != secret
        assert secret not in token
        assert len(token) == 2 * CSRF_SECRET_LENGTH  # mask + masked secret
        # Readable, Strict, and no session cookie of any kind.
        assert response.cookies["csrftoken"]["httponly"] == ""
        assert response.cookies["csrftoken"]["samesite"] == "Strict"
        assert REFRESH_COOKIE not in response.cookies

    def test_is_never_cached(self) -> None:
        response = Client().get(CSRF_URL)
        directives = {d.strip() for d in response["Cache-Control"].split(",")}
        assert {"no-store", "no-cache", "private"} <= directives

    def test_the_returned_token_passes_the_unchanged_double_submit_check(
        self, user: User, login: Any
    ) -> None:
        session = login(user.email)
        token, _secret = _bootstrap(session.client)

        response = _refresh(session, token)

        assert response.status_code == 200
        assert "access_token" in response.json()

    def test_returned_token_works_for_logout_too(self, user: User, login: Any) -> None:
        session = login(user.email)
        token, _secret = _bootstrap(session.client)
        response = session.client.post(LOGOUT_URL, HTTP_X_CSRFTOKEN=token, HTTP_ORIGIN=ORIGIN)
        assert response.status_code == 204
        assert AuthSession.objects.get(user=user).revoke_reason == RevokeReason.LOGOUT

    def test_repeated_bootstraps_keep_the_secret_and_every_token_stays_valid(
        self, user: User, login: Any
    ) -> None:
        # A second tab (or a retry) bootstraps while the cookie exists: same secret, new mask.
        session = login(user.email)
        first, secret = _bootstrap(session.client)
        second, secret_again = _bootstrap(session.client)

        assert secret_again == secret
        assert first != second
        assert _refresh(session, first).status_code == 200
        assert _refresh(session, second).status_code == 200

    def test_missing_header_is_refused(self, user: User, login: Any) -> None:
        session = login(user.email)
        _bootstrap(session.client)
        response = _refresh(session, None)
        assert response.status_code == 403
        assert response.json()["code"] == "csrf_failed"
        assert AuthSession.objects.get(user=user).revoked_at is None

    @pytest.mark.parametrize("token", ["x" * 64, "short", "0" * 32, "!" * 64])
    def test_invalid_header_is_refused(self, user: User, login: Any, token: str) -> None:
        session = login(user.email)
        _bootstrap(session.client)
        response = _refresh(session, token)
        assert response.status_code == 403
        assert response.json()["code"] == "csrf_failed"

    def test_another_clients_token_is_refused(self, user: User, login: Any) -> None:
        # Two first-visit bootstraps race: each gets its own secret. A token is valid only with
        # the cookie it was issued for (why the frontend serialises the bootstrap across tabs).
        session = login(user.email)
        _bootstrap(session.client)
        foreign, foreign_secret = _bootstrap(Client())
        assert foreign_secret != session.client.cookies["csrftoken"].value

        response = _refresh(session, foreign)

        assert response.status_code == 403
        assert response.json()["code"] == "csrf_failed"

    def test_the_token_without_its_cookie_is_refused(self, user: User, login: Any) -> None:
        session = login(user.email)
        token, _secret = _bootstrap(session.client)
        del session.client.cookies["csrftoken"]
        response = _refresh(session, token)
        assert response.status_code == 403
        assert response.json()["code"] == "csrf_failed"

    def test_origin_and_referer_checks_still_apply(self, user: User, login: Any) -> None:
        session = login(user.email)
        token, _secret = _bootstrap(session.client)
        assert _refresh(session, token, HTTP_ORIGIN="https://evil.example").status_code == 403
        bad_referer = session.client.post(
            REFRESH_URL, secure=True, HTTP_X_CSRFTOKEN=token, HTTP_REFERER="https://evil.example/"
        )
        assert bad_referer.status_code == 403

    def test_the_token_is_not_a_credential(self, db: Any) -> None:
        # Without a session it authenticates nothing: no refresh cookie, no access token.
        client = Client(enforce_csrf_checks=True)
        token, _secret = _bootstrap(client)
        refresh = client.post(REFRESH_URL, HTTP_X_CSRFTOKEN=token, HTTP_ORIGIN=ORIGIN)
        assert refresh.status_code == 401
        me = client.get("/api/v1/auth/me/", HTTP_AUTHORIZATION=f"Bearer {token}")
        assert me.status_code == 401
        me_header = client.get("/api/v1/auth/me/", HTTP_X_CSRFTOKEN=token)
        assert me_header.status_code == 401

    def test_the_token_and_secret_are_never_logged(
        self, user: User, login: Any, caplog: pytest.LogCaptureFixture
    ) -> None:
        caplog.set_level(logging.DEBUG)
        session = login(user.email)
        token, secret = _bootstrap(session.client)
        assert _refresh(session, token).status_code == 200
        assert _refresh(session, "x" * 64).status_code == 403  # a failure is logged too

        logged = "\n".join(
            f"{record.getMessage()} {record.__dict__!r}" for record in caplog.records
        )
        assert caplog.records  # the requests were logged
        assert token not in logged
        assert secret not in logged
