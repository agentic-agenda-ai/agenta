use agenta_protocol::InputCommand;
use std::collections::HashSet;

pub fn normalize(commands: &mut [InputCommand]) -> Result<(), String> {
    let mut ids = HashSet::new();
    let mut names = HashSet::new();
    for command in commands {
        let trigger = command.trigger.trim();
        if !trigger.strip_prefix('/').is_some_and(|name| {
            !name.is_empty()
                && !name.chars().any(char::is_whitespace)
                && !name.contains(['/', '：', ':'])
        }) {
            return Err("指令名须以 / 开头，名称中不能有空格或冒号".into());
        }
        if command.id.trim().is_empty() || !ids.insert(command.id.clone()) {
            return Err("指令 ID 缺失或重复".into());
        }
        command.trigger = trigger.into();
        for name in std::iter::once(&mut command.trigger).chain(&mut command.aliases) {
            *name = name.trim().trim_end_matches(['：', ':']).trim_end().into();
            if name.is_empty() || name.contains(['\r', '\n']) {
                return Err("请填写有效的指令别名，每行一个".into());
            }
            if !names.insert(name.clone()) {
                return Err(format!("指令名或别名重复：{name}"));
            }
        }
    }
    Ok(())
}

pub fn parse<'a, 'b>(
    commands: &'a [InputCommand],
    text: &'b str,
) -> Option<(&'a InputCommand, &'b str)> {
    let text = text.trim_start();
    commands
        .iter()
        .flat_map(|command| {
            std::iter::once(&command.trigger)
                .chain(&command.aliases)
                .filter_map(move |name| {
                    if name.is_empty() {
                        return None;
                    }
                    let tail = text.strip_prefix(name.as_str())?;
                    // Chinese aliases can be written directly before the task.
                    let accepts_adjacent = !name.starts_with('/')
                        && name
                            .chars()
                            .last()
                            .is_some_and(|ch| matches!(ch, '\u{3400}'..='\u{9fff}'));
                    (accepts_adjacent || tail.chars().next().is_none_or(is_separator)).then_some((
                        name.len(),
                        command,
                        tail,
                    ))
                })
        })
        .max_by_key(|(length, _, _)| *length)
        .map(|(_, command, tail)| (command, tail.trim_start_matches(is_separator).trim_end()))
}

fn is_separator(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '：' | ':')
}

#[cfg(test)]
mod tests {
    use super::*;
    use agenta_protocol::AppSettings;

    #[test]
    fn matches_configured_commands_and_preserves_chinese_aliases() {
        let mut commands = AppSettings::default().input_commands;
        commands[2].trigger = "/开发".into();
        let examples = [
            (" /todo： 添加测试 ", "todo", "添加测试"),
            ("\n/inbox 排查反馈\n附加信息", "inbox", "排查反馈\n附加信息"),
            (" /开发 编写补丁", "start", "编写补丁"),
            (" 帮我做一个示例", "start", "一个示例"),
            ("记一下要讨论", "todo", "要讨论"),
            ("/开发： ", "start", ""),
        ];
        for (text, id, content) in examples {
            let (command, rest) = parse(&commands, text).unwrap();
            assert_eq!(command.id, id);
            assert_eq!(rest, content);
        }
        for text in ["/todos 添加测试", "/do 添加测试", "/开发文档", "先记一下"] {
            assert!(parse(&commands, text).is_none(), "{text}");
        }
    }

    #[test]
    fn normalizes_names_and_rejects_ambiguous_or_invalid_configuration() {
        let mut commands = AppSettings::default().input_commands;
        commands[2].trigger = " /build ".into();
        commands[2].aliases = vec![" 开始： ".into()];
        normalize(&mut commands).unwrap();
        assert_eq!(commands[2].trigger, "/build");
        assert_eq!(commands[2].aliases, ["开始"]);

        commands[0].aliases.push("/build".into());
        assert!(normalize(&mut commands).is_err());
        commands[0].aliases.pop();
        commands[0].trigger = "/with spaces".into();
        assert!(normalize(&mut commands).is_err());
    }
}
