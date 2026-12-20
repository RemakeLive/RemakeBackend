//! Validate overlay source using the same pinned prebuilt compiler as the app.
use std::{path::PathBuf, process::Stdio, time::Duration};

use serde_json::{json, Value};
use tiktools_plugin_api::{
    PluginRequest, PluginResponse, METHOD_CALL, TIKTOOLS_PLUGIN_PROTOCOL_VERSION,
};
use tiktools_toolchain_contract::{
    CompileWidgetRequest, CompileWidgetResponse, COMPILE_WIDGET_ACTION, MAX_TEMPLATE_BYTES,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Semaphore,
    time::timeout,
};

const MAX_REPLY_BYTES: usize = 2 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(5);
static PROCESSES: Semaphore = Semaphore::const_new(2);

pub async fn validate(source: &str, behavior: &Value) -> Result<(), &'static str> {
    if source.len() > MAX_TEMPLATE_BYTES {
        return Err("invalidTemplate");
    }
    let _permit = timeout(DEADLINE, PROCESSES.acquire())
        .await
        .map_err(|_| "compilerUnavailable")?
        .map_err(|_| "compilerUnavailable")?;
    let path = std::env::var_os("REMAKE_TOOLCHAIN_BIN")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/usr/local/bin/tiktools-toolchain"));
    if !path.is_absolute() {
        return Err("compilerUnavailable");
    }
    let request = CompileWidgetRequest {
        source: source.into(),
        behavior: behavior.clone(),
        scope: "[data-widget-doc=\"backup\"]".into(),
    };
    let call = PluginRequest::new(
        "overlay-validation",
        METHOD_CALL,
        json!({"type":"action","action":{"typeId":COMPILE_WIDGET_ACTION,"config":request}}),
    );
    let payload = serde_json::to_vec(&call).map_err(|_| "compilerUnavailable")?;
    let len = u32::try_from(payload.len()).map_err(|_| "compilerUnavailable")?;
    let mut child = Command::new(path)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| "compilerUnavailable")?;
    let mut input = child.stdin.take().ok_or("compilerUnavailable")?;
    let output = child.stdout.take().ok_or("compilerUnavailable")?;
    let bytes = timeout(DEADLINE, async {
        input.write_all(&len.to_le_bytes()).await?;
        input.write_all(&payload).await?;
        input.shutdown().await?;
        drop(input);
        let mut bytes = Vec::new();
        output
            .take((MAX_REPLY_BYTES + 5) as u64)
            .read_to_end(&mut bytes)
            .await?;
        if bytes.len() > MAX_REPLY_BYTES + 4 || !child.wait().await?.success() {
            return Err(std::io::ErrorKind::InvalidData.into());
        }
        Ok::<_, std::io::Error>(bytes)
    })
    .await
    .map_err(|_| "compilerUnavailable")?
    .map_err(|_| "compilerUnavailable")?;
    let (size, rest) = bytes
        .split_first_chunk::<4>()
        .ok_or("compilerUnavailable")?;
    if u32::from_le_bytes(*size) as usize != rest.len() {
        return Err("compilerUnavailable");
    }
    let reply: PluginResponse = serde_json::from_slice(rest).map_err(|_| "compilerUnavailable")?;
    if reply.protocol_version != TIKTOOLS_PLUGIN_PROTOCOL_VERSION
        || reply.id != call.id
        || !reply.ok
    {
        return Err("compilerUnavailable");
    }
    let result = reply
        .result
        .and_then(|mut result| result.get_mut("result").map(Value::take))
        .ok_or("compilerUnavailable")?;
    let result: CompileWidgetResponse =
        serde_json::from_value(result).map_err(|_| "compilerUnavailable")?;
    match (result.compiled, result.diagnostics.is_empty()) {
        (Some(_), true) => Ok(()),
        (None, false) => Err("invalidTemplate"),
        _ => Err("compilerUnavailable"),
    }
}
