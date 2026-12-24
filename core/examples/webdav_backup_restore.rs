//! Test-only native restore peer for the offline WebDAV acceptance harness.
use lists_core::{Store, SyncConfig};
use std::{env, path::Path};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut arguments = env::args().skip(1);
    let dir = arguments.next().ok_or("missing fresh data directory")?;
    let endpoint = url::Url::parse(&arguments.next().ok_or("missing loopback WebDAV endpoint")?)?;
    if arguments.next().is_some()
        || endpoint.scheme() != "http"
        || endpoint.host_str() != Some("127.0.0.1")
        || endpoint.port().is_none()
        || !endpoint.username().is_empty()
        || endpoint.password().is_some()
        || Path::new(&dir).exists()
    {
        return Err("use a fresh data directory and a disposable loopback WebDAV endpoint".into());
    }
    let store = Store::open(dir)?;
    store.set_sync_config(SyncConfig::WebDav {
        url: endpoint.into(),
        user: env::var("LISTS_SYNC_USER")?,
    })?;
    store.set_sync_password(Some(env::var("LISTS_SYNC_PASSWORD")?));
    store.set_sync_passphrase(Some(env::var("LISTS_SYNC_PASSPHRASE")?));
    let copies = store.storage_backups()?;
    let [copy] = copies.as_slice() else {
        return Err("expected exactly one test backup".into());
    };
    store.restore_storage_backup(copy.device.clone(), copy.name.clone(), false)?;
    Ok(())
}
