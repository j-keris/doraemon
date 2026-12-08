use crate::commands::clipboard::write_text_to_clipboard;
use crate::db::AppState;
use crate::models::{SnippetInput, SnippetItem};
use chrono::Local;
use rusqlite::{params, params_from_iter, types::Value};
use tauri::{AppHandle, Manager, State};
use uuid::Uuid;

const MAX_LIST_SNIPPETS: usize = 500;

fn escape_like(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '%' | '_' | '\\' => {
                out.push('\\');
                out.push(ch);
            }
            _ => out.push(ch),
        }
    }
    out
}

fn row_to_snippet(r: &rusqlite::Row<'_>) -> rusqlite::Result<SnippetItem> {
    let use_count: i64 = r.get(5)?;
    Ok(SnippetItem {
        id: r.get(0)?,
        title: r.get(1)?,
        keyword: r.get(2)?,
        category: r.get(3)?,
        content: r.get(4)?,
        use_count: use_count.max(0) as u64,
        created_at: r.get(6)?,
        updated_at: r.get(7)?,
    })
}

fn template_uses_clipboard(tpl: &str) -> bool {
    let mut rest = tpl;
    while let Some(start) = rest.find("{{") {
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find("}}") else {
            return false;
        };
        if after_open[..end].trim().eq_ignore_ascii_case("clipboard") {
            return true;
        }
        rest = &after_open[end + 2..];
    }
    false
}

/// Single-pass template renderer substituting `{{date}}`, `{{time}}`, `{{datetime}}`,
/// `{{uuid}}`, and `{{clipboard}}` without recursively expanding substituted values.
pub fn render_snippet_template(tpl: &str, clipboard_text: &str) -> String {
    let now = Local::now();
    let date = now.format("%Y-%m-%d").to_string();
    let time = now.format("%H:%M:%S").to_string();
    let datetime = now.format("%Y-%m-%d %H:%M:%S").to_string();
    render_snippet_template_with(tpl, &date, &time, &datetime, clipboard_text, || {
        Uuid::new_v4().to_string()
    })
}

fn render_snippet_template_with<F>(
    tpl: &str,
    date: &str,
    time: &str,
    datetime: &str,
    clipboard_text: &str,
    mut next_uuid: F,
) -> String
where
    F: FnMut() -> String,
{
    let mut out = String::with_capacity(tpl.len());
    let mut rest = tpl;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find("}}") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let token = &after_open[..end];
        match token.trim() {
            "date" => out.push_str(date),
            "time" => out.push_str(time),
            "datetime" => out.push_str(datetime),
            "uuid" => out.push_str(&next_uuid()),
            "clipboard" => out.push_str(clipboard_text),
            _ => {
                out.push_str("{{");
                out.push_str(token);
                out.push_str("}}");
            }
        }
        rest = &after_open[end + 2..];
    }
    out.push_str(rest);
    out
}

#[tauri::command]
pub async fn list_snippets(
    state: State<'_, AppState>,
    query: Option<String>,
    category: Option<String>,
) -> Result<Vec<SnippetItem>, String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let mut sql = String::from(
            "SELECT id, title, keyword, category, content, use_count, created_at, updated_at
             FROM snippets WHERE 1 = 1",
        );
        let mut values: Vec<Value> = Vec::new();

        if let Some(cat) = category
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty() && *s != "all" && *s != "全部")
        {
            sql.push_str(" AND category = ?");
            values.push(Value::Text(cat.to_string()));
        }

        if let Some(q) = query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            let pattern = format!("%{}%", escape_like(q));
            sql.push_str(
                " AND (title LIKE ? ESCAPE '\\' OR keyword LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\' OR category LIKE ? ESCAPE '\\')",
            );
            for _ in 0..4 {
                values.push(Value::Text(pattern.clone()));
            }
        }

        sql.push_str(&format!(
            " ORDER BY use_count DESC, updated_at DESC LIMIT {MAX_LIST_SNIPPETS}"
        ));

        let conn = db.read_conn()?;
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params_from_iter(values.iter()), row_to_snippet)
            .map_err(|e| e.to_string())?;

        let mut items = Vec::new();
        for row in rows {
            items.push(row.map_err(|e| e.to_string())?);
        }
        Ok(items)
    })
    .await
    .map_err(|e| format!("读取短语列表失败: {e}"))?
}

#[tauri::command]
pub async fn upsert_snippet(
    state: State<'_, AppState>,
    input: SnippetInput,
) -> Result<SnippetItem, String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let title = input.title.trim().to_string();
        if title.is_empty() {
            return Err("短语标题不能为空".to_string());
        }
        if input.content.is_empty() {
            return Err("短语内容不能为空".to_string());
        }
        let keyword = input.keyword.trim().to_string();
        let category = {
            let c = input.category.trim();
            if c.is_empty() {
                "通用".to_string()
            } else {
                c.to_string()
            }
        };
        let now = chrono::Utc::now().timestamp_millis();

        let conn = db.conn.lock().map_err(|e| e.to_string())?;

        if let Some(existing_id) = input
            .id
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let updated = conn
                .execute(
                    "UPDATE snippets
                     SET title = ?1, keyword = ?2, category = ?3, content = ?4, updated_at = ?5
                     WHERE id = ?6",
                    params![title, keyword, category, input.content, now, existing_id],
                )
                .map_err(|e| e.to_string())?;
            if updated > 0 {
                return conn
                    .query_row(
                        "SELECT id, title, keyword, category, content, use_count, created_at, updated_at
                         FROM snippets WHERE id = ?1",
                        params![existing_id],
                        row_to_snippet,
                    )
                    .map_err(|e| e.to_string());
            }

            conn.execute(
                "INSERT INTO snippets (id, title, keyword, category, content, use_count, created_at, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?6)",
                params![existing_id, title, keyword, category, input.content, now],
            )
            .map_err(|e| e.to_string())?;
            return Ok(SnippetItem {
                id: existing_id.to_string(),
                title,
                keyword,
                category,
                content: input.content,
                use_count: 0,
                created_at: now,
                updated_at: now,
            });
        }

        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO snippets (id, title, keyword, category, content, use_count, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, 0, ?6, ?6)",
            params![id, title, keyword, category, input.content, now],
        )
        .map_err(|e| e.to_string())?;

        Ok(SnippetItem {
            id,
            title,
            keyword,
            category,
            content: input.content,
            use_count: 0,
            created_at: now,
            updated_at: now,
        })
    })
    .await
    .map_err(|e| format!("保存短语失败: {e}"))?
}

#[tauri::command]
pub async fn delete_snippet(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let affected = conn
            .execute("DELETE FROM snippets WHERE id = ?1", params![id])
            .map_err(|e| e.to_string())?;
        if affected == 0 {
            return Err("未找到对应的短语模板".to_string());
        }
        Ok(())
    })
    .await
    .map_err(|e| format!("删除短语失败: {e}"))?
}

#[tauri::command]
pub async fn render_and_copy_snippet(app: AppHandle, id: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let content: String = {
            let conn = state.db.read_conn()?;
            conn.query_row(
                "SELECT content FROM snippets WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .map_err(|_| "未找到对应的短语模板".to_string())?
        };

        let clipboard_text = if template_uses_clipboard(&content) {
            arboard::Clipboard::new()
                .and_then(|mut cb| cb.get_text())
                .unwrap_or_default()
        } else {
            String::new()
        };
        let rendered = render_snippet_template(&content, &clipboard_text);

        write_text_to_clipboard(&state, &rendered)?;

        let now = chrono::Utc::now().timestamp_millis();
        let conn = state.db.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE snippets SET use_count = use_count + 1, updated_at = ?1 WHERE id = ?2",
            params![now, id],
        )
        .map_err(|e| e.to_string())?;

        Ok(rendered)
    })
    .await
    .map_err(|e| format!("渲染短语失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn renders_all_supported_placeholders() {
        let mut seq = 0u32;
        let out = render_snippet_template_with(
            "d={{date}} t={{time}} dt={{datetime}} u1={{uuid}} u2={{uuid}} c={{clipboard}} keep={{unknown}}",
            "2026-12-05",
            "09:30:00",
            "2026-12-05 09:30:00",
            "scope",
            || {
                seq += 1;
                format!("uuid-{seq}")
            },
        );
        assert_eq!(
            out,
            "d=2026-12-05 t=09:30:00 dt=2026-12-05 09:30:00 u1=uuid-1 u2=uuid-2 c=scope keep={{unknown}}"
        );
    }

    #[test]
    fn does_not_recursively_expand_clipboard_placeholders() {
        let out = render_snippet_template_with(
            "val={{clipboard}} on {{date}}",
            "2026-12-05",
            "09:30:00",
            "2026-12-05 09:30:00",
            "{{date}} {{clipboard}}",
            || "u".to_string(),
        );
        assert_eq!(out, "val={{date}} {{clipboard}} on 2026-12-05");
    }

    #[test]
    fn public_render_snippet_template_handles_unclosed_braces() {
        let rendered = render_snippet_template("feat({{clipboard}}): {{unclosed", "ocr");
        assert_eq!(rendered, "feat(ocr): {{unclosed");
    }

    #[test]
    fn detects_clipboard_placeholder_lazily() {
        assert!(template_uses_clipboard("hello {{clipboard}}"));
        assert!(template_uses_clipboard("hello {{  clipboard }}"));
        assert!(template_uses_clipboard("hello {{ CLIPBOARD }}"));
        assert!(!template_uses_clipboard("today is {{date}}"));
        assert!(!template_uses_clipboard("plain clipboard text"));
        assert!(!template_uses_clipboard("unclosed {{clipboard"));
    }
}
