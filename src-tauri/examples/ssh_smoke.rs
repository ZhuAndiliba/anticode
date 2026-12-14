use antigravity_desktop::remote::Remote;
use tokio::io::{AsyncBufReadExt, BufReader};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let alias = std::env::args()
        .nth(1)
        .ok_or_else(|| anyhow::anyhow!("Usage: ssh_smoke <ssh-alias>"))?;
    let remote = Remote::connect(&alias).await?;
    for _ in 0..40 {
        if let Some(url) = remote.oauth_url() {
            println!("OAuth: {url}");
            println!("Submit the callback via non-echoing stdin; type status to probe GetStatus.");
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines.next_line().await? {
        if line == "status" {
            println!(
                "GetStatus: {:?}",
                remote.unary("GetStatus", serde_json::json!({})).await
            );
        } else if let Err(err) = remote.submit_callback(&line).await {
            eprintln!("{err}");
        }
    }
    Ok(())
}
