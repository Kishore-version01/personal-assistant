"""Shared Supabase client factory configured for reliable HTTP/1.1 transport."""

from __future__ import annotations

from typing import Any

import httpx
import supabase
from supabase.lib.client_options import SyncClientOptions


def create_supabase_client(url: str, key: str) -> Any:
    """Create a Supabase client using HTTP/1.1 with bounded keep-alive and timeouts.

    Disabling HTTP/2 avoids ``RemoteProtocolError`` / ``<StreamReset error_code:1>``
    failures seen when ``postgrest-py`` reuses or opens HTTP/2 streams against
    Supabase/Cloudflare edge proxies in long-running scheduler workers.
    """
    clean_url = url.strip()
    clean_key = "".join(key.split())
    limits = httpx.Limits(max_keepalive_connections=10, keepalive_expiry=30.0)
    transport = httpx.HTTPTransport(http2=False, retries=1, limits=limits)
    http_client = httpx.Client(
        http2=False,
        timeout=httpx.Timeout(15.0, connect=5.0),
        limits=limits,
        transport=transport,
    )
    options = SyncClientOptions(httpx_client=http_client)
    return supabase.create_client(clean_url, clean_key, options=options)
