use super::*;

/// An ACP provider that closes stdout while staying alive. Closing stdout is
/// the failure mode the runtime loop must treat as a crash, not a normal end.
fn provider(close_after: &str) -> AcpLaunch {
    let mut launch = AcpLaunch::shell(
        "EOF ACP fixture",
        r#"
while IFS= read -r request; do
    id=${request#*'"id":'}
    id=${id%%,*}
    case "$request" in
        *'"method":"initialize"'*)
            printf '{"id":%s,"result":{"agentCapabilities":{}}}\n' "$id"
            ;;
        *'"method":"session/new"'*)
            printf '{"id":%s,"result":{"sessionId":"fresh"}}\n' "$id"
            if [ "$CLOSE_AFTER" = "new" ]; then
                exec 1>&-
                exec sleep 10
            fi
            ;;
        *'"method":"session/prompt"'*)
            if [ "$CLOSE_AFTER" = "prompt" ]; then
                exec 1>&-
                exec sleep 10
            fi
            ;;
        *'"method":"session/close"'*) exit 0 ;;
        *) exit 1 ;;
    esac
done
"#,
    );
    launch.env.push(("CLOSE_AFTER".into(), close_after.into()));
    launch
}

async fn run_until_eof(ctx: RuntimeContext, launch: AcpLaunch) -> anyhow::Error {
    let (_commands, rx) = mpsc::channel(1);
    let (sink, _events) = crate::lifecycle::test_channel();
    tokio::time::timeout(Duration::from_secs(5), run(ctx, rx, sink, launch))
        .await
        .expect("ACP run should observe stdout EOF promptly")
        .expect_err("stdout EOF must not look like a normal runtime exit")
}

#[tokio::test]
async fn stdout_eof_after_handshake_fails_the_run() {
    let ctx = composer_context(std::env::temp_dir());
    let error = run_until_eof(ctx, provider("new")).await;
    assert!(format!("{error:#}").contains("已关闭输出"), "{error:#}");
}

#[tokio::test]
async fn stdout_eof_during_a_prompt_fails_the_run() {
    let mut ctx = composer_context(std::env::temp_dir());
    ctx.initial_prompt = Some("hello".into());
    let error = run_until_eof(ctx, provider("prompt")).await;
    assert!(format!("{error:#}").contains("已关闭输出"), "{error:#}");
}
