use super::*;
use crate::{new_id, Store};
use agenta_protocol::{
    AddMemoryParams, Memory, MemoryMode, MemoryScope, Session, Todo, UpdateMemoryParams,
};
use chrono::{DateTime, Duration, Utc};
use std::path::{Path, PathBuf};

fn add_params(
    scope: MemoryScope,
    scope_id: &str,
    title: Option<&str>,
    mode: Option<MemoryMode>,
    content: &str,
) -> AddMemoryParams {
    AddMemoryParams {
        scope,
        scope_id: scope_id.to_string(),
        title: title.map(str::to_string),
        mode,
        content: content.to_string(),
    }
}

fn update_params(
    id: &str,
    content: &str,
    title: Option<&str>,
    mode: Option<MemoryMode>,
    scope: Option<MemoryScope>,
    scope_id: Option<&str>,
) -> UpdateMemoryParams {
    UpdateMemoryParams {
        id: id.to_string(),
        title: title.map(str::to_string),
        mode,
        content: content.to_string(),
        scope,
        scope_id: scope_id.map(str::to_string),
    }
}

async fn fixture() -> (Store, PathBuf) {
    let raw = std::env::temp_dir().join(format!("agenta-memory-test-{}", new_id()));
    let store = Store::open(&raw.join("agenta.db")).await.unwrap();
    let home = store.home().to_path_buf();
    (store, home)
}

async fn cleanup(store: &Store, home: PathBuf) {
    store.pool().close().await;
    let _ = std::fs::remove_dir_all(home);
}

fn read(path: &Path) -> String {
    std::fs::read_to_string(path).unwrap()
}

fn timestamp(millis: i64) -> DateTime<Utc> {
    DateTime::from_timestamp_millis(millis).unwrap()
}

#[tokio::test]
async fn add_persists_markdown_index_and_scope_layout() {
    let (store, home) = fixture().await;
    assert_eq!(root(&store), home.join("memory"));
    assert!(!home.join("memory").exists(), "fresh store must stay lazy");
    let t0 = timestamp(1_767_000_000_000);
    let global = add(
        &store,
        add_params(
            MemoryScope::Global,
            "ignored",
            Some("优化完自动合并并重启 App"),
            Some(MemoryMode::Always),
            "每次优化完后，合到本地 main；若没有排队的优化，直接重启 App 体验最新版。",
        ),
        t0,
    )
    .await
    .unwrap();
    assert_eq!(global.scope, MemoryScope::Global);
    assert_eq!(global.scope_id, GLOBAL_SCOPE_ID);
    assert_eq!(global.title, "优化完自动合并并重启 App");
    assert_eq!(global.mode, MemoryMode::Always);
    assert!(global.source_session_id.is_none());
    assert_eq!(global.created_at, t0);
    let path = PathBuf::from(&global.file_path);
    assert!(path.is_absolute());
    assert!(path.starts_with(home.join("memory").join("global")));
    let name = path.file_name().and_then(|name| name.to_str()).unwrap();
    assert!(name.starts_with("优化完自动合并并重启-app--"), "{name}");
    assert!(name.ends_with(".md"), "{name}");
    let raw = read(&path);
    assert!(raw.starts_with("---\n"));
    assert!(raw.contains("mode: always"));
    assert!(raw.contains("createdAt:"));
    assert!(raw.contains("updatedAt:"));
    assert!(
        raw.contains("每次优化完后，合到本地 main；若没有排队的优化，直接重启 App 体验最新版。")
    );
    let index = read(&home.join("memory/global/index.md"));
    assert!(index.contains("优化完自动合并并重启 App"));
    assert!(index.contains("always"));
    assert!(index.contains(name));

    let todo = add(
        &store,
        add_params(MemoryScope::Todo, "todo-1", None, None, "## 阶段结论\n细节"),
        t0 + Duration::minutes(1),
    )
    .await
    .unwrap();
    assert_eq!(todo.title, "阶段结论");
    assert_eq!(todo.mode, MemoryMode::OnDemand);
    assert!(PathBuf::from(&todo.file_path).starts_with(home.join("memory/todos/todo-1")));
    assert!(home.join("memory/todos/todo-1/index.md").is_file());

    let project = add(
        &store,
        add_params(
            MemoryScope::Project,
            "workspace:abc",
            Some("仓库规则"),
            Some(MemoryMode::Always),
            "规则正文",
        ),
        t0 + Duration::minutes(2),
    )
    .await
    .unwrap();
    assert_eq!(project.scope, MemoryScope::Project);
    assert_eq!(project.scope_id, "workspace:abc");
    assert!(
        PathBuf::from(&project.file_path).starts_with(home.join("memory/projects/workspace:abc"))
    );
    assert!(home
        .join("memory/projects/workspace:abc/index.md")
        .is_file());

    let global_list = list(&store, MemoryScope::Global, "anything").await.unwrap();
    assert_eq!(global_list.len(), 1);
    assert_eq!(global_list[0].id, global.id);
    assert_eq!(
        list(&store, MemoryScope::Todo, "todo-1")
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        list(&store, MemoryScope::Project, "workspace:abc")
            .await
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        list(&store, MemoryScope::Project, "missing")
            .await
            .unwrap()
            .len(),
        0
    );

    let all_memories = all(&store).await.unwrap();
    let ids: Vec<&str> = all_memories
        .iter()
        .map(|memory| memory.id.as_str())
        .collect();
    assert_eq!(
        ids,
        vec![project.id.as_str(), todo.id.as_str(), global.id.as_str()]
    );
    let fetched = get(&store, &todo.id).await.unwrap().expect("memory");
    assert_eq!(fetched.content, "## 阶段结论\n细节");
    assert!(get(&store, "missing-id").await.unwrap().is_none());
    assert_eq!(legacy_count(&store).await.unwrap(), 0);
    cleanup(&store, home).await;
}

#[tokio::test]
async fn remember_dedupes_keeps_full_content_and_defaults_on_demand() {
    let (store, home) = fixture().await;
    let t0 = timestamp(1_767_000_000_000);
    let first = remember(
        &store,
        MemoryScope::Todo,
        "t1",
        "  CI 只在 Linux 上失败  ",
        Some("s1"),
        t0,
    )
    .await
    .unwrap();
    assert_eq!(first.title, "CI 只在 Linux 上失败");
    assert_eq!(first.mode, MemoryMode::OnDemand);
    assert_eq!(first.content, "CI 只在 Linux 上失败");
    assert_eq!(first.source_session_id.as_deref(), Some("s1"));
    let again = remember(
        &store,
        MemoryScope::Todo,
        "t1",
        "CI 只在 Linux 上失败",
        Some("s2"),
        t0 + Duration::minutes(5),
    )
    .await
    .unwrap();
    assert_eq!(again.id, first.id);
    assert_eq!(again.created_at, t0);
    assert_eq!(again.updated_at, t0 + Duration::minutes(5));
    assert_eq!(again.source_session_id.as_deref(), Some("s2"));
    let kept = remember(
        &store,
        MemoryScope::Todo,
        "t1",
        "CI 只在 Linux 上失败",
        None,
        t0 + Duration::minutes(10),
    )
    .await
    .unwrap();
    assert_eq!(kept.source_session_id.as_deref(), Some("s2"));
    assert_eq!(
        list(&store, MemoryScope::Todo, "t1").await.unwrap().len(),
        1
    );
    assert!(remember(&store, MemoryScope::Todo, "t1", "   ", None, t0)
        .await
        .is_err());

    let global = remember(
        &store,
        MemoryScope::Global,
        "ignored",
        "## 资源\nhdfs://va/shared",
        None,
        t0,
    )
    .await
    .unwrap();
    assert_eq!(global.scope_id, GLOBAL_SCOPE_ID);
    assert_eq!(global.title, "资源");

    let huge = "长".repeat(2500);
    let stored = remember(
        &store,
        MemoryScope::Todo,
        "t1",
        &huge,
        None,
        t0 + Duration::minutes(11),
    )
    .await
    .unwrap();
    assert_eq!(stored.content.chars().count(), 2500);
    let listed = list(&store, MemoryScope::Todo, "t1").await.unwrap();
    assert_eq!(
        listed
            .iter()
            .find(|memory| memory.id == stored.id)
            .unwrap()
            .content
            .chars()
            .count(),
        2500
    );

    let rule = "规".repeat(600);
    let always = add(
        &store,
        add_params(
            MemoryScope::Project,
            "p1",
            Some("长规则"),
            Some(MemoryMode::Always),
            &rule,
        ),
        t0,
    )
    .await
    .unwrap();
    assert_eq!(always.content.chars().count(), 600);
    assert_eq!(always.mode, MemoryMode::Always);
    assert_eq!(ALWAYS_RULE_RECOMMENDED_CHARS, 500);
    assert_eq!(ALWAYS_RULES_MAX_CHARS, 4000);
    assert_eq!(MEMORY_INDEX_MAX_LINES, 200);
    assert_eq!(MEMORY_INDEX_MAX_CHARS, 6000);
    cleanup(&store, home).await;
}

#[tokio::test]
async fn add_rejects_duplicates_and_update_renames_moves_and_keeps_source() {
    let (store, home) = fixture().await;
    let t0 = timestamp(1_767_000_000_000);
    let first = add(
        &store,
        add_params(
            MemoryScope::Todo,
            "t1",
            Some("标题 A"),
            Some(MemoryMode::Always),
            "内容 A",
        ),
        t0,
    )
    .await
    .unwrap();
    let file_before = PathBuf::from(&first.file_path);
    let duplicate = add(
        &store,
        add_params(MemoryScope::Todo, "t1", Some("别的标题"), None, "内容 A"),
        t0,
    )
    .await
    .unwrap_err();
    assert!(duplicate.to_string().contains("已存在相同内容"));
    let derived = add(
        &store,
        add_params(MemoryScope::Todo, "t1", None, None, "- 第二条\n细节"),
        t0 + Duration::minutes(1),
    )
    .await
    .unwrap();
    assert_eq!(derived.title, "第二条");
    assert_eq!(derived.mode, MemoryMode::OnDemand);

    let later = t0 + Duration::minutes(5);
    let updated = update(
        &store,
        update_params(
            &first.id,
            "内容 B",
            Some("标题 B"),
            Some(MemoryMode::OnDemand),
            None,
            None,
        ),
        later,
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(updated.id, first.id);
    assert_eq!(updated.title, "标题 B");
    assert_eq!(updated.mode, MemoryMode::OnDemand);
    assert_eq!(updated.content, "内容 B");
    assert_eq!(updated.created_at, t0);
    assert_eq!(updated.updated_at, later);
    let file_after = PathBuf::from(&updated.file_path);
    assert_ne!(file_after, file_before);
    assert!(!file_before.exists());
    assert!(file_after.is_file());
    let raw = read(&file_after);
    assert!(raw.contains("mode: on_demand"));
    assert!(raw.contains("标题 B"));
    assert!(!raw.contains("mode: always"));
    let index = read(&home.join("memory/todos/t1/index.md"));
    assert!(index.contains("标题 B"));
    assert!(!index.contains("标题 A"));

    assert!(update(
        &store,
        update_params("missing-id", "x", None, None, None, None),
        later,
    )
    .await
    .unwrap()
    .is_none());
    let duplicate = update(
        &store,
        update_params(&derived.id, "内容 B", None, None, None, None),
        later,
    )
    .await
    .unwrap_err();
    assert!(duplicate.to_string().contains("已存在相同内容"));

    let project_mem = add(
        &store,
        add_params(
            MemoryScope::Project,
            "p1",
            Some("项目规则"),
            Some(MemoryMode::Always),
            "项目正文",
        ),
        t0,
    )
    .await
    .unwrap();
    let project_file = PathBuf::from(&project_mem.file_path);
    let moved = update(
        &store,
        update_params(
            &project_mem.id,
            "todo 正文",
            None,
            None,
            Some(MemoryScope::Todo),
            Some("t9"),
        ),
        later,
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(moved.scope, MemoryScope::Todo);
    assert_eq!(moved.scope_id, "t9");
    assert_eq!(moved.title, "项目规则");
    assert_eq!(moved.mode, MemoryMode::Always);
    assert_eq!(moved.content, "todo 正文");
    let moved_file = PathBuf::from(&moved.file_path);
    assert!(moved_file.starts_with(home.join("memory/todos/t9")));
    assert!(!project_file.exists());
    assert!(list(&store, MemoryScope::Project, "p1")
        .await
        .unwrap()
        .is_empty());
    assert!(list(&store, MemoryScope::Todo, "t9")
        .await
        .unwrap()
        .iter()
        .any(|memory| memory.id == moved.id));
    assert!(!read(&home.join("memory/projects/p1/index.md")).contains("项目规则"));
    assert!(read(&home.join("memory/todos/t9/index.md")).contains("项目规则"));

    let missing_target = update(
        &store,
        update_params(&moved.id, "x", None, None, Some(MemoryScope::Project), None),
        later,
    )
    .await
    .unwrap_err();
    assert!(missing_target
        .to_string()
        .contains("切换记忆作用域时必须提供目标 ID"));

    let kept = update(
        &store,
        update_params(&moved.id, "## 新标题\n正文", None, None, None, None),
        later,
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(kept.title, "项目规则");
    let derived_title = update(
        &store,
        update_params(&moved.id, "## 新标题\n正文", Some("   "), None, None, None),
        later,
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(derived_title.title, "新标题");
    cleanup(&store, home).await;
}

#[tokio::test]
async fn search_matches_title_and_content_and_orders_by_update() {
    let (store, home) = fixture().await;
    let t0 = timestamp(1_767_000_000_000);
    let a = add(
        &store,
        add_params(
            MemoryScope::Global,
            "ignored",
            Some("性能"),
            None,
            "KV cache 命中率 92",
        ),
        t0,
    )
    .await
    .unwrap();
    let b = add(
        &store,
        add_params(
            MemoryScope::Global,
            "global",
            Some("百分比"),
            None,
            "100% 命中",
        ),
        t0 + Duration::minutes(1),
    )
    .await
    .unwrap();
    let c = add(
        &store,
        add_params(
            MemoryScope::Todo,
            "t1",
            Some("发布"),
            Some(MemoryMode::Always),
            "发布窗口是周三",
        ),
        t0 + Duration::minutes(2),
    )
    .await
    .unwrap();
    let d = add(
        &store,
        add_params(
            MemoryScope::Todo,
            "t1",
            Some("English"),
            None,
            "Hello World",
        ),
        t0 + Duration::minutes(3),
    )
    .await
    .unwrap();
    let scopes = vec![
        (MemoryScope::Global, "whatever".to_string()),
        (MemoryScope::Todo, "t1".to_string()),
    ];
    let hits = search(&store, &scopes, Some("命中率"), 10).await.unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].id, a.id);
    let literal = search(&store, &scopes, Some("%"), 10).await.unwrap();
    assert_eq!(literal.len(), 1);
    assert_eq!(literal[0].id, b.id);
    let by_title = search(&store, &scopes, Some("发布"), 10).await.unwrap();
    assert_eq!(by_title.len(), 1);
    assert_eq!(by_title[0].id, c.id);
    let case = search(&store, &scopes, Some("hello"), 10).await.unwrap();
    assert_eq!(case.len(), 1);
    assert_eq!(case[0].id, d.id);
    let recent = search(&store, &scopes, None, 10).await.unwrap();
    assert_eq!(
        recent
            .iter()
            .map(|memory| memory.id.as_str())
            .collect::<Vec<_>>(),
        vec![d.id.as_str(), c.id.as_str(), b.id.as_str(), a.id.as_str()]
    );
    let limited = search(&store, &scopes, None, 0).await.unwrap();
    assert_eq!(limited.len(), 1);
    assert_eq!(limited[0].id, d.id);
    let none = search(&store, &scopes, Some("%%"), 10).await.unwrap();
    assert!(none.is_empty());
    let invalid = search(
        &store,
        &[(MemoryScope::Todo, "../escape".to_string())],
        None,
        10,
    )
    .await;
    assert!(invalid.is_err());
    cleanup(&store, home).await;
}

#[tokio::test]
async fn delete_updates_indexes_and_external_edits_are_detected() {
    let (store, home) = fixture().await;
    let t0 = timestamp(1_767_000_000_000);
    let first = add(
        &store,
        add_params(
            MemoryScope::Global,
            "global",
            Some("第一条"),
            None,
            "旧内容",
        ),
        t0,
    )
    .await
    .unwrap();
    let second = add(
        &store,
        add_params(
            MemoryScope::Global,
            "global",
            Some("第二条"),
            Some(MemoryMode::Always),
            "保留",
        ),
        t0 + Duration::minutes(1),
    )
    .await
    .unwrap();
    let path = PathBuf::from(&first.file_path);
    assert!(delete(&store, &first.id).await.unwrap());
    assert!(!path.exists());
    assert!(!delete(&store, &first.id).await.unwrap());
    assert!(get(&store, &first.id).await.unwrap().is_none());
    let index = read(&home.join("memory/global/index.md"));
    assert!(!index.contains("第一条"));
    assert!(index.contains("第二条"));

    let second_path = PathBuf::from(&second.file_path);
    let original = read(&second_path);
    let edited = original.replace("保留", "外部编辑后的新内容");
    assert_ne!(original, edited);
    std::fs::write(&second_path, edited).unwrap();
    let listed = list(&store, MemoryScope::Global, "global").await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].content, "外部编辑后的新内容");
    assert_eq!(listed[0].id, second.id);

    std::fs::write(
        home.join("memory/global/extra.md"),
        "---\nid: external-1\ntitle: 外部文件\nmode: on_demand\ncreatedAt: \"2026-01-01T00:00:00Z\"\nupdatedAt: \"2026-01-01T00:00:00Z\"\n---\n\n外部正文\n",
    )
    .unwrap();
    let listed = list(&store, MemoryScope::Global, "global").await.unwrap();
    assert_eq!(listed.len(), 2);
    assert!(listed
        .iter()
        .any(|memory| memory.id == "external-1" && memory.content == "外部正文"));
    std::fs::remove_file(&second_path).unwrap();
    let listed = list(&store, MemoryScope::Global, "global").await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "external-1");

    add(
        &store,
        add_params(MemoryScope::Todo, "todo-x", Some("A"), None, "a"),
        t0,
    )
    .await
    .unwrap();
    add(
        &store,
        add_params(MemoryScope::Todo, "todo-x", Some("B"), None, "b"),
        t0,
    )
    .await
    .unwrap();
    assert_eq!(
        delete_for_scope(&store, MemoryScope::Todo, "todo-x")
            .await
            .unwrap(),
        2
    );
    assert!(list(&store, MemoryScope::Todo, "todo-x")
        .await
        .unwrap()
        .is_empty());
    assert!(!home.join("memory/todos/todo-x").exists());
    assert_eq!(
        delete_for_scope(&store, MemoryScope::Todo, "missing-scope")
            .await
            .unwrap(),
        0
    );
    cleanup(&store, home).await;
}

async fn insert_legacy_row(
    store: &Store,
    id: &str,
    scope: &str,
    scope_id: &str,
    content: &str,
    source: Option<&str>,
    created_at: i64,
    updated_at: i64,
) {
    sqlx::query(
        "INSERT INTO memories(id,scope,scope_id,content,source_session_id,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?)",
    )
    .bind(id)
    .bind(scope)
    .bind(scope_id)
    .bind(content)
    .bind(source)
    .bind(created_at)
    .bind(updated_at)
    .execute(store.pool())
    .await
    .unwrap();
}

#[tokio::test]
async fn migration_exports_legacy_rows_archives_agent_and_group_and_is_idempotent() {
    let raw = std::env::temp_dir().join(format!("agenta-memory-migrate-{}", new_id()));
    let db = raw.join("agenta.db");
    let store = Store::open(&db).await.unwrap();
    let home = store.home().to_path_buf();
    sqlx::query("DELETE FROM meta WHERE key='memory_store_version'")
        .execute(store.pool())
        .await
        .unwrap();
    insert_legacy_row(
        &store,
        "11111111-1111-4111-8111-111111111111",
        "global",
        "ignored",
        "## 开发机\n- hg",
        Some("s-global"),
        1_000_000,
        1_000_000,
    )
    .await;
    insert_legacy_row(
        &store,
        "22222222-2222-4222-8222-222222222222",
        "todo",
        "todo-1",
        "  - 阶段结论\n\n    细节  \n",
        None,
        2_000_000,
        3_000_000,
    )
    .await;
    insert_legacy_row(
        &store,
        "33333333-3333-4333-8333-333333333333",
        "agent",
        "agent-1",
        "个人偏好",
        Some("s-agent"),
        4_000_000,
        4_000_000,
    )
    .await;
    insert_legacy_row(
        &store,
        "44444444-4444-4444-8444-444444444444",
        "group",
        "group-1",
        "组内经验",
        None,
        5_000_000,
        5_000_000,
    )
    .await;
    insert_legacy_row(
        &store,
        "55555555-5555-4555-8555-555555555555",
        "todo",
        "../escape",
        "非法作用域内容",
        None,
        6_000_000,
        6_000_000,
    )
    .await;
    store.pool().close().await;

    let store = Store::open(&db).await.unwrap();
    assert_eq!(store.home().to_path_buf(), home);
    let version: Option<String> =
        sqlx::query_scalar("SELECT value FROM meta WHERE key='memory_store_version'")
            .fetch_optional(store.pool())
            .await
            .unwrap();
    assert_eq!(version.as_deref(), Some("1"));

    let global = list(&store, MemoryScope::Global, "global").await.unwrap();
    assert_eq!(global.len(), 1);
    let g = &global[0];
    assert_eq!(g.id, "11111111-1111-4111-8111-111111111111");
    assert_eq!(g.title, "开发机");
    assert_eq!(g.mode, MemoryMode::OnDemand);
    assert_eq!(g.content, "## 开发机\n- hg");
    assert_eq!(g.source_session_id.as_deref(), Some("s-global"));
    assert_eq!(g.created_at, timestamp(1_000_000));
    assert_eq!(g.updated_at, timestamp(1_000_000));
    assert!(PathBuf::from(&g.file_path).ends_with("memory/global/开发机--11111111.md"));

    let todo = list(&store, MemoryScope::Todo, "todo-1").await.unwrap();
    assert_eq!(todo.len(), 1);
    assert_eq!(todo[0].title, "阶段结论");
    assert_eq!(todo[0].content, "  - 阶段结论\n\n    细节  \n");
    assert_eq!(todo[0].mode, MemoryMode::OnDemand);
    assert_eq!(todo[0].created_at, timestamp(2_000_000));
    assert_eq!(todo[0].updated_at, timestamp(3_000_000));
    assert!(
        PathBuf::from(&todo[0].file_path).ends_with("memory/todos/todo-1/阶段结论--22222222.md")
    );
    let todo_file = read(Path::new(&todo[0].file_path));
    assert!(
        todo_file.ends_with("---\n\n  - 阶段结论\n\n    细节  \n\n"),
        "migration must preserve indentation and newlines: {todo_file:?}"
    );

    assert_eq!(all(&store).await.unwrap().len(), 2);
    assert_eq!(legacy_count(&store).await.unwrap(), 3);
    assert!(!home.join("memory/escape").exists());
    assert!(home
        .join("memory/_legacy/agent/agent-1/个人偏好--33333333.md")
        .is_file());
    assert!(home
        .join("memory/_legacy/group/group-1/组内经验--44444444.md")
        .is_file());
    assert!(home
        .join("memory/_legacy/todo/escape/非法作用域内容--55555555.md")
        .is_file());
    let legacy_index = read(&home.join("memory/_legacy/index.md"));
    assert!(legacy_index.contains("个人偏好"));
    assert!(legacy_index.contains("组内经验"));

    let todo_path = PathBuf::from(&todo[0].file_path);
    let original = read(&todo_path);
    std::fs::write(&todo_path, original.replace("    细节  ", "    外部修订  ")).unwrap();
    sqlx::query("DELETE FROM meta WHERE key='memory_store_version'")
        .execute(store.pool())
        .await
        .unwrap();
    store.pool().close().await;
    let store = Store::open(&db).await.unwrap();
    let todo = list(&store, MemoryScope::Todo, "todo-1").await.unwrap();
    assert_eq!(todo.len(), 1);
    assert_eq!(todo[0].content, "  - 阶段结论\n\n    外部修订  \n");
    assert_eq!(legacy_count(&store).await.unwrap(), 3);
    let version: Option<String> =
        sqlx::query_scalar("SELECT value FROM meta WHERE key='memory_store_version'")
            .fetch_optional(store.pool())
            .await
            .unwrap();
    assert_eq!(version.as_deref(), Some("1"));
    cleanup(&store, home).await;
}

#[tokio::test]
async fn path_isolation_rejects_traversal_and_symlinks() {
    let (store, home) = fixture().await;
    let t0 = timestamp(1_767_000_000_000);
    for bad in [
        "../outside",
        "..",
        ".",
        "a/b",
        "a\\b",
        "/tmp/abs",
        "",
        "   ",
        ".hidden",
    ] {
        let error = add(
            &store,
            add_params(MemoryScope::Todo, bad, Some("bad"), None, "x"),
            t0,
        )
        .await
        .unwrap_err();
        assert!(
            error.to_string().contains("记忆作用域 ID"),
            "bad={bad:?} error={error}"
        );
        assert!(list(&store, MemoryScope::Todo, bad).await.is_err());
        assert!(delete_for_scope(&store, MemoryScope::Todo, bad)
            .await
            .is_err());
        assert!(remember(&store, MemoryScope::Todo, bad, "x", None, t0)
            .await
            .is_err());
    }
    let too_long = "a".repeat(201);
    assert!(add(
        &store,
        add_params(MemoryScope::Project, &too_long, None, None, "x"),
        t0,
    )
    .await
    .is_err());
    assert!(!home.join("memory/outside").exists());

    let project = add(
        &store,
        add_params(MemoryScope::Project, "workspace:abc", Some("P"), None, "p"),
        t0,
    )
    .await
    .unwrap();
    assert_eq!(project.scope_id, "workspace:abc");
    assert!(
        PathBuf::from(&project.file_path).starts_with(home.join("memory/projects/workspace:abc"))
    );
    let todo = add(
        &store,
        add_params(MemoryScope::Todo, "t1", Some("T"), None, "t"),
        t0,
    )
    .await
    .unwrap();

    let outside = std::env::temp_dir().join(format!("agenta-memory-outside-{}", new_id()));
    std::fs::create_dir_all(&outside).unwrap();
    let decoy = outside.join("decoy.md");
    std::fs::write(
        &decoy,
        "---\nid: outside-id\ntitle: OUTSIDE_SECRET\nmode: on_demand\ncreatedAt: \"2026-01-01T00:00:00Z\"\nupdatedAt: \"2026-01-01T00:00:00Z\"\n---\n\nOUTSIDE_SECRET_BODY\n",
    )
    .unwrap();
    std::os::unix::fs::symlink(&decoy, home.join("memory/todos/t1/link.md")).unwrap();
    let listed = list(&store, MemoryScope::Todo, "t1").await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, todo.id);
    assert!(all(&store)
        .await
        .unwrap()
        .iter()
        .all(|memory| memory.title != "OUTSIDE_SECRET"));
    assert!(get(&store, "outside-id").await.unwrap().is_none());
    assert!(!delete(&store, "outside-id").await.unwrap());
    let hits = search(
        &store,
        &[(MemoryScope::Todo, "t1".to_string())],
        Some("OUTSIDE_SECRET"),
        10,
    )
    .await
    .unwrap();
    assert!(hits.is_empty());
    assert!(decoy.is_file());

    let evil_outside = outside.join("evil-scope");
    std::fs::create_dir_all(&evil_outside).unwrap();
    std::fs::copy(&decoy, evil_outside.join("decoy.md")).unwrap();
    std::os::unix::fs::symlink(&evil_outside, home.join("memory/projects/evil")).unwrap();
    assert!(list(&store, MemoryScope::Project, "evil").await.is_err());
    assert!(add(
        &store,
        add_params(MemoryScope::Project, "evil", Some("x"), None, "x"),
        t0,
    )
    .await
    .is_err());
    assert!(delete_for_scope(&store, MemoryScope::Project, "evil")
        .await
        .is_err());
    assert!(all(&store)
        .await
        .unwrap()
        .iter()
        .all(|memory| memory.title != "OUTSIDE_SECRET"));
    assert_eq!(std::fs::read_dir(&evil_outside).unwrap().count(), 1);

    let (store2, home2) = fixture().await;
    let outside_root = outside.join("root-outside");
    std::fs::create_dir_all(&outside_root).unwrap();
    std::os::unix::fs::symlink(&outside_root, home2.join("memory")).unwrap();
    assert!(add(
        &store2,
        add_params(MemoryScope::Global, "global", Some("x"), None, "x"),
        t0,
    )
    .await
    .is_err());
    assert!(list(&store2, MemoryScope::Global, "global").await.is_err());
    assert_eq!(std::fs::read_dir(&outside_root).unwrap().count(), 0);
    std::fs::remove_file(home2.join("memory")).unwrap();
    std::fs::remove_file(home.join("memory/todos/t1/link.md")).unwrap();
    std::fs::remove_file(home.join("memory/projects/evil")).unwrap();

    cleanup(&store, home).await;
    cleanup(&store2, home2).await;
    let _ = std::fs::remove_dir_all(&outside);
}

#[tokio::test]
async fn slow_lookup_reads_frontmatter_with_long_multibyte_body() {
    let (store, home) = fixture().await;
    let global_dir = home.join("memory/global");
    std::fs::create_dir_all(&global_dir).unwrap();
    // Guarantee every 1024-byte read boundary falls inside a 4-byte emoji so
    // a whole-prefix UTF-8 check can never recognize the frontmatter.
    let mut pad = 0usize;
    let (prefix, title) = loop {
        let title = format!("手动{}", "x".repeat(pad));
        let prefix = format!(
            "---\nid: long-frontmatter\ntitle: {title}\nmode: on_demand\ncreatedAt: \"2026-01-01T00:00:00Z\"\nupdatedAt: \"2026-01-01T00:00:00Z\"\nsourceSessionId: sess-long\n---\n\n"
        );
        if prefix.len() % 4 != 0 {
            break (prefix, title);
        }
        pad += 1;
    };
    let body = "😀".repeat(20_000);
    std::fs::write(
        global_dir.join("manual-name.md"),
        format!("{prefix}{body}\n"),
    )
    .unwrap();

    let found = get(&store, "long-frontmatter")
        .await
        .unwrap()
        .expect("long multibyte body must not hide valid frontmatter");
    assert_eq!(found.id, "long-frontmatter");
    assert_eq!(found.title, title);
    assert_eq!(found.content, body);
    assert_eq!(found.scope, MemoryScope::Global);
    assert!(referenced_by_session(&store, "sess-long").await.unwrap());
    let listed = list(&store, MemoryScope::Global, "global").await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, "long-frontmatter");
    assert_eq!(listed[0].content, body);
    assert!(delete(&store, "long-frontmatter").await.unwrap());
    assert!(!referenced_by_session(&store, "sess-long").await.unwrap());
    cleanup(&store, home).await;
}

#[tokio::test]
async fn session_reference_and_store_cleanup_remove_markdown_state() {
    let (store, home) = fixture().await;
    let t0 = timestamp(1_767_000_000_000);
    let session: Session = serde_json::from_value(serde_json::json!({
        "id": "sess-1",
        "runtime": "fake",
        "status": "waiting_input",
        "title": "t",
        "agentId": "agent",
        "model": "fake",
        "effort": "medium",
        "unread": false,
        "eventCount": 0,
        "createdAt": t0,
        "updatedAt": t0,
    }))
    .unwrap();
    store.save_session(&session).await.unwrap();
    let memory = remember(
        &store,
        MemoryScope::Global,
        "global",
        "fixture memory",
        Some("sess-1"),
        t0,
    )
    .await
    .unwrap();
    let error = store.delete_session_checked("sess-1").await.unwrap_err();
    let blocked = error
        .downcast_ref::<crate::store::SessionDeletionBlocked>()
        .expect("deletion should be blocked by memory reference");
    assert!(blocked.0.contains("记忆"));
    assert!(delete(&store, &memory.id).await.unwrap());
    store.delete_session_checked("sess-1").await.unwrap();

    let todo = Todo::new("Memory todo");
    store.save_todo(&todo).await.unwrap();
    let todo_memory = add(
        &store,
        add_params(MemoryScope::Todo, &todo.id, Some("笔记"), None, "正文"),
        t0,
    )
    .await
    .unwrap();
    assert!(PathBuf::from(&todo_memory.file_path).is_file());
    store.delete_todo_and_detach(&todo.id, &[]).await.unwrap();
    assert!(list(&store, MemoryScope::Todo, &todo.id)
        .await
        .unwrap()
        .is_empty());
    assert!(!home.join("memory/todos").join(&todo.id).exists());

    let todo2 = Todo::new("Direct delete");
    store.save_todo(&todo2).await.unwrap();
    add(
        &store,
        add_params(MemoryScope::Todo, &todo2.id, Some("笔记"), None, "正文"),
        t0,
    )
    .await
    .unwrap();
    assert!(store.delete_todo(&todo2.id).await.unwrap());
    assert!(list(&store, MemoryScope::Todo, &todo2.id)
        .await
        .unwrap()
        .is_empty());

    add(
        &store,
        add_params(MemoryScope::Global, "global", Some("G"), None, "g"),
        t0,
    )
    .await
    .unwrap();
    assert!(home.join("memory").exists());
    store.clear_all().await.unwrap();
    assert!(!home.join("memory").exists());
    assert!(all(&store).await.unwrap().is_empty());
    assert_eq!(legacy_count(&store).await.unwrap(), 0);
    let again = add(
        &store,
        add_params(MemoryScope::Global, "global", Some("G2"), None, "g2"),
        t0,
    )
    .await
    .unwrap();
    assert!(PathBuf::from(&again.file_path).is_file());
    cleanup(&store, home).await;
}

#[tokio::test]
async fn store_open_uses_database_parent_as_home_and_isolates_memories() {
    let raw_a = std::env::temp_dir().join(format!("agenta-memory-home-a-{}", new_id()));
    let raw_b = std::env::temp_dir().join(format!("agenta-memory-home-b-{}", new_id()));
    let db_a = raw_a.join("nested").join("agenta.db");
    let db_b = raw_b.join("agenta.db");
    let store_a = Store::open(&db_a).await.unwrap();
    let store_b = Store::open(&db_b).await.unwrap();
    let home_a = store_a.home().to_path_buf();
    let home_b = store_b.home().to_path_buf();
    assert_eq!(home_a, std::fs::canonicalize(raw_a.join("nested")).unwrap());
    assert_ne!(home_a, home_b);
    let t0 = timestamp(1_767_000_000_000);
    let a = add(
        &store_a,
        add_params(MemoryScope::Todo, "shared-todo", Some("A"), None, "a"),
        t0,
    )
    .await
    .unwrap();
    let b = add(
        &store_b,
        add_params(MemoryScope::Todo, "shared-todo", Some("B"), None, "b"),
        t0,
    )
    .await
    .unwrap();
    assert!(PathBuf::from(&a.file_path).starts_with(home_a.join("memory")));
    assert!(PathBuf::from(&b.file_path).starts_with(home_b.join("memory")));
    assert_eq!(
        list(&store_a, MemoryScope::Todo, "shared-todo")
            .await
            .unwrap()[0]
            .content,
        "a"
    );
    assert_eq!(
        list(&store_b, MemoryScope::Todo, "shared-todo")
            .await
            .unwrap()[0]
            .content,
        "b"
    );
    cleanup(&store_a, home_a).await;
    cleanup(&store_b, home_b).await;
    let _ = std::fs::remove_dir_all(raw_a);
    let _ = std::fs::remove_dir_all(raw_b);
}

#[tokio::test]
async fn add_and_update_preserve_markdown_whitespace() {
    let (store, home) = fixture().await;
    let t0 = timestamp(1_767_000_000_000);
    let body = "  - 步骤一\n\n    ```bash\n    echo hi\n    ```\n\n";
    let memory = add(
        &store,
        add_params(
            MemoryScope::Todo,
            "raw-todo",
            Some("手册"),
            Some(MemoryMode::OnDemand),
            body,
        ),
        t0,
    )
    .await
    .unwrap();
    assert_eq!(memory.content, body);
    assert!(read(Path::new(&memory.file_path)).ends_with(&format!("---\n\n{body}\n")));
    let listed = list(&store, MemoryScope::Todo, "raw-todo").await.unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].content, body);

    let blank = add(
        &store,
        add_params(MemoryScope::Todo, "raw-todo", Some("空白"), None, " \n\t "),
        t0,
    )
    .await;
    assert!(blank.is_err());

    let updated_body = "    缩进更新\n\n尾随  \n";
    let updated = update(
        &store,
        update_params(&memory.id, updated_body, None, None, None, None),
        t0 + Duration::minutes(1),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(updated.content, updated_body);
    assert!(read(Path::new(&updated.file_path)).ends_with(&format!("---\n\n{updated_body}\n")));
    let listed = list(&store, MemoryScope::Todo, "raw-todo").await.unwrap();
    assert_eq!(listed[0].content, updated_body);

    let blank_update = update(
        &store,
        update_params(&memory.id, " \n ", None, None, None, None),
        t0 + Duration::minutes(2),
    )
    .await;
    assert!(blank_update.is_err());
    let listed = list(&store, MemoryScope::Todo, "raw-todo").await.unwrap();
    assert_eq!(listed[0].content, updated_body);
    cleanup(&store, home).await;
}

#[tokio::test]
async fn failed_cross_scope_move_leaves_source_and_no_duplicate() {
    let (store, home) = fixture().await;
    let t0 = timestamp(1_767_000_000_000);
    let source = add(
        &store,
        add_params(
            MemoryScope::Todo,
            "t-move",
            Some("手册"),
            Some(MemoryMode::OnDemand),
            "旧正文",
        ),
        t0,
    )
    .await
    .unwrap();
    let other = add(
        &store,
        add_params(
            MemoryScope::Global,
            "global",
            Some("其他"),
            Some(MemoryMode::OnDemand),
            "其他资料",
        ),
        t0,
    )
    .await
    .unwrap();
    let old_path = PathBuf::from(&source.file_path);
    let other_path = PathBuf::from(&other.file_path);

    super::disk::fail_next_index_write();
    let failed = update(
        &store,
        update_params(
            &source.id,
            "新正文",
            Some("手册"),
            None,
            Some(MemoryScope::Global),
            None,
        ),
        t0 + Duration::minutes(1),
    )
    .await;
    assert!(failed.is_err());
    assert!(old_path.is_file());
    assert!(other_path.is_file());
    assert_eq!(
        list(&store, MemoryScope::Todo, "t-move")
            .await
            .unwrap()
            .len(),
        1
    );
    let global = list(&store, MemoryScope::Global, "global").await.unwrap();
    assert_eq!(global.len(), 1);
    assert_eq!(global[0].id, other.id);
    assert_eq!(global[0].content, "其他资料");
    let found = get(&store, &source.id)
        .await
        .unwrap()
        .expect("source memory");
    assert_eq!(found.scope, MemoryScope::Todo);
    assert_eq!(found.content, "旧正文");
    let global_dir = home.join("memory/global");
    let global_markdown_files = std::fs::read_dir(&global_dir)
        .unwrap()
        .filter_map(|entry| entry.ok())
        .filter(|entry| {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            name.ends_with(".md") && name != "index.md"
        })
        .count();
    assert_eq!(global_markdown_files, 1);

    let moved = update(
        &store,
        update_params(
            &source.id,
            "新正文",
            Some("手册"),
            None,
            Some(MemoryScope::Global),
            None,
        ),
        t0 + Duration::minutes(2),
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(moved.scope, MemoryScope::Global);
    assert_eq!(moved.content, "新正文");
    assert!(!old_path.exists());
    assert_eq!(
        list(&store, MemoryScope::Todo, "t-move")
            .await
            .unwrap()
            .len(),
        0
    );
    assert_eq!(
        list(&store, MemoryScope::Global, "global")
            .await
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        get(&store, &source.id).await.unwrap().unwrap().scope,
        MemoryScope::Global
    );
    assert_eq!(
        get(&store, &other.id).await.unwrap().unwrap().content,
        "其他资料"
    );

    // Real permission failure: the source directory stays readable but cannot
    // be written or have files removed; the move must fail before publishing.
    let locked = add(
        &store,
        add_params(
            MemoryScope::Todo,
            "t-locked",
            Some("受限"),
            Some(MemoryMode::OnDemand),
            "受限正文",
        ),
        t0,
    )
    .await
    .unwrap();
    let locked_path = PathBuf::from(&locked.file_path);
    let locked_dir = locked_path.parent().unwrap().to_path_buf();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o555)).unwrap();
    let probe = locked_dir.join(".probe");
    let enforced = std::fs::write(&probe, b"x").is_err();
    if enforced {
        let blocked = update(
            &store,
            update_params(
                &locked.id,
                "不能写入",
                None,
                None,
                Some(MemoryScope::Global),
                None,
            ),
            t0 + Duration::minutes(3),
        )
        .await;
        std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(blocked.is_err());
        assert!(locked_path.is_file());
        let locked_list = list(&store, MemoryScope::Todo, "t-locked").await.unwrap();
        assert_eq!(locked_list[0].content, "受限正文");
        let global = list(&store, MemoryScope::Global, "global").await.unwrap();
        assert_eq!(global.len(), 2);
        assert!(global.iter().all(|memory| memory.id != locked.id));
        let found = get(&store, &locked.id)
            .await
            .unwrap()
            .expect("locked memory");
        assert_eq!(found.scope, MemoryScope::Todo);
        assert_eq!(found.content, "受限正文");
        assert!(other_path.is_file());
    } else {
        let _ = std::fs::remove_file(&probe);
        std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    cleanup(&store, home).await;
}

#[tokio::test]
async fn destination_index_directory_blocks_cross_scope_move() {
    let (store, home) = fixture().await;
    let t0 = timestamp(1_767_000_000_000);
    let memory = add(
        &store,
        add_params(
            MemoryScope::Todo,
            "t-index",
            Some("手册"),
            Some(MemoryMode::OnDemand),
            "正文",
        ),
        t0,
    )
    .await
    .unwrap();
    let old_path = PathBuf::from(&memory.file_path);
    let global_dir = home.join("memory/global");
    std::fs::create_dir_all(global_dir.join("index.md")).unwrap();
    let blocked = update(
        &store,
        update_params(
            &memory.id,
            "迁移正文",
            Some("手册"),
            None,
            Some(MemoryScope::Global),
            None,
        ),
        t0 + Duration::minutes(1),
    )
    .await;
    assert!(blocked.is_err());
    assert!(old_path.is_file());
    let todo = list(&store, MemoryScope::Todo, "t-index").await.unwrap();
    assert_eq!(todo.len(), 1);
    assert_eq!(todo[0].content, "正文");
    let global = list(&store, MemoryScope::Global, "global").await.unwrap();
    assert!(global.is_empty());
    let found = get(&store, &memory.id)
        .await
        .unwrap()
        .expect("source memory");
    assert_eq!(found.scope, MemoryScope::Todo);
    assert_eq!(found.content, "正文");
    assert!(global_dir.join("index.md").is_dir());
    cleanup(&store, home).await;
}

#[tokio::test]
async fn case_alias_update_is_in_place_without_data_loss() {
    let (store, home) = fixture().await;
    let t0 = timestamp(1_767_000_000_000);
    let memory = add(
        &store,
        add_params(
            MemoryScope::Global,
            "global",
            Some("Foo"),
            Some(MemoryMode::OnDemand),
            "旧内容",
        ),
        t0,
    )
    .await
    .unwrap();
    let path = PathBuf::from(&memory.file_path);
    let dir = path.parent().unwrap().to_path_buf();
    let probe = dir.join("CaseProbe.tmp");
    std::fs::write(&probe, "x").unwrap();
    let case_insensitive = std::fs::metadata(dir.join("caseprobe.tmp")).is_ok();
    let _ = std::fs::remove_file(&probe);
    if case_insensitive {
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        let upper = dir.join(format!("F{}", &name[1..]));
        std::fs::rename(&path, &upper).unwrap();
        let updated = update(
            &store,
            update_params(&memory.id, "新内容", Some("Foo"), None, None, None),
            t0 + Duration::minutes(1),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(updated.content, "新内容");
        assert_eq!(updated.scope, MemoryScope::Global);
        let files: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .map(|entry| entry.file_name().to_string_lossy().to_string())
            .filter(|name| name.ends_with(".md") && name != "index.md")
            .collect();
        assert_eq!(files.len(), 1, "files: {files:?}");
        assert!(std::fs::read_to_string(dir.join(&files[0]))
            .unwrap()
            .contains("新内容"));
        let found = get(&store, &memory.id).await.unwrap().expect("memory");
        assert_eq!(found.content, "新内容");
        let hidden = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with('.'))
            .count();
        assert_eq!(hidden, 0);
    } else {
        // Simulate a case-insensitive alias on a case-sensitive filesystem:
        // two directory entries for one inode must still be an in-place update.
        let alias_dir = home.join("alias");
        std::fs::create_dir_all(&alias_dir).unwrap();
        let old_path = alias_dir.join("Foo--abcd1234.md");
        let target_path = alias_dir.join("foo--abcd1234.md");
        let old_text = "---\nid: alias-id\ntitle: Foo\nmode: on_demand\ncreatedAt: \"2026-01-01T00:00:00Z\"\nupdatedAt: \"2026-01-01T00:00:00Z\"\n---\n\n旧内容\n";
        std::fs::write(&old_path, old_text).unwrap();
        std::fs::hard_link(&old_path, &target_path).unwrap();
        assert!(super::disk::same_file_identity(&old_path, &target_path).await);
        let alias_memory = Memory {
            id: "alias-id".into(),
            scope: MemoryScope::Global,
            scope_id: GLOBAL_SCOPE_ID.into(),
            title: "Foo".into(),
            mode: MemoryMode::OnDemand,
            file_path: String::new(),
            content: "新内容".into(),
            source_session_id: None,
            created_at: t0,
            updated_at: t0 + Duration::minutes(1),
        };
        let (saved, pending) =
            super::disk::relocate_memory_unlocked(&store, alias_memory, &old_path, &alias_dir)
                .await
                .unwrap();
        assert!(pending.is_none(), "same inode must update in place");
        assert_eq!(saved.content, "新内容");
        assert_eq!(
            saved.file_path,
            target_path
                .canonicalize()
                .unwrap()
                .to_string_lossy()
                .to_string()
        );
        assert!(std::fs::read_to_string(&target_path)
            .unwrap()
            .contains("新内容"));
        assert!(old_path.is_file());
        assert!(std::fs::read_to_string(&old_path)
            .unwrap()
            .contains("旧内容"));
        let hidden = std::fs::read_dir(&alias_dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.file_name().to_string_lossy().starts_with('.'))
            .count();
        assert_eq!(hidden, 0);
    }
    cleanup(&store, home).await;
}
