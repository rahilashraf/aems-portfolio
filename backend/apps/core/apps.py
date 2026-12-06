from django.apps import AppConfig


class CoreConfig(AppConfig):
    """Shared, domain-agnostic infrastructure: health checks, base models, request context,
    structured logging, Problem Details error handling, API conventions and documentation."""

    name = "apps.core"
    label = "core"
    verbose_name = "Core"

    def ready(self) -> None:
        from django.core.signals import request_finished  # noqa: PLC0415

        from . import checks  # noqa: F401, PLC0415 - registers system checks
        from .logging import configure_structlog  # noqa: PLC0415
        from .request_context import clear_request_context_on_request_finished  # noqa: PLC0415

        configure_structlog()
        from django.conf import settings  # noqa: PLC0415

        from .tenant_context import check_no_tenant_context_on_request_finished  # noqa: PLC0415

        # ADR-0022 §5.1 point 9: tests and debug builds assert that no tenant context outlives a
        # request. Not enabled in production (one extra query per request).
        if getattr(settings, "TENANT_CONTEXT_REQUEST_CHECK", settings.DEBUG):
            request_finished.connect(
                check_no_tenant_context_on_request_finished,
                dispatch_uid="apps.core.check_no_tenant_context",
            )
        request_finished.connect(
            clear_request_context_on_request_finished,
            dispatch_uid="apps.core.clear_request_context",
        )
