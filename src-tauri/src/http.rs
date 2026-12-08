use std::sync::OnceLock;
use std::time::Duration;

static SHARED_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
static SYNC_HTTP_CLIENT: OnceLock<reqwest::Client> = OnceLock::new();

/// Shared connection-pooled HTTP client for general external API calls (AI, translator, network info).
/// Per-request timeouts should be applied on each `RequestBuilder::timeout(...)`.
pub fn shared_http_client() -> &'static reqwest::Client {
    SHARED_HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(8)
            .tcp_keepalive(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build shared reqwest client")
    })
}

/// Shared connection-pooled HTTP client for direct Tailscale LAN/peer sync calls (`no_proxy`).
pub fn sync_http_client() -> &'static reqwest::Client {
    SYNC_HTTP_CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .connect_timeout(Duration::from_secs(6))
            .pool_idle_timeout(Duration::from_secs(60))
            .pool_max_idle_per_host(8)
            .tcp_keepalive(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build sync reqwest client")
    })
}

/// Streams a `reqwest::Response` into a `Vec<u8>` with a hard upper byte bound to prevent OOM
/// from malicious or oversized upstream responses.
pub async fn read_response_bytes_capped(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, String> {
    if let Some(len) = resp.content_length() {
        if len as usize > max_bytes {
            return Err(format!("响应体过大（超过 {} 字节限制）", max_bytes));
        }
    }
    let initial_cap = resp
        .content_length()
        .map(|l| (l as usize).min(max_bytes).min(1024 * 1024))
        .unwrap_or(0);
    let mut out = Vec::with_capacity(initial_cap);
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("读取响应流失败: {e}"))?
    {
        if out.len().saturating_add(chunk.len()) > max_bytes {
            return Err(format!("响应体过大（超过 {} 字节限制）", max_bytes));
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Streams a `reqwest::Response` into a UTF-8 `String` (lossy fallback) with a hard byte bound.
pub async fn read_response_text_capped(
    resp: reqwest::Response,
    max_bytes: usize,
) -> Result<String, String> {
    let bytes = read_response_bytes_capped(resp, max_bytes).await?;
    Ok(match String::from_utf8(bytes) {
        Ok(s) => s,
        Err(e) => String::from_utf8_lossy(e.as_bytes()).into_owned(),
    })
}
