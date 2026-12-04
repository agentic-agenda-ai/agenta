import type { Project, Todo } from "../protocol";

export function todoProject(todo: Todo, projects: readonly Project[]): Project | undefined {
  if (todo.projectId) return projects.find((project) => project.id === todo.projectId);
  // Match the migration's original directory project even when newer projects share its directory.
  return projects.find((project) => project.id === `workspace:${todo.workspaceIds[0]}`)
    ?? projects.find((project) => project.isDefault);
}

export function projectName(project: Project, defaultLabel: string): string {
  return project.isDefault && project.name === "个人待办" ? defaultLabel : project.name;
}


export function projectDisplayNames(projects: readonly Project[], defaultLabel: string): ReadonlyMap<string, string> {
  const byName = new Map<string, string[]>();
  for (const project of projects) {
    const name = projectName(project, defaultLabel);
    const ids = byName.get(name) ?? [];
    ids.push(project.id);
    byName.set(name, ids);
  }

  const labels = new Map<string, string>();
  for (const [name, ids] of byName) {
    let suffix = 1;
    for (const id of ids.sort()) {
      let label = name;
      if (ids.length > 1) {
        do { label = `${name} (${suffix++})`; } while (byName.has(label));
      }
      labels.set(id, label);
    }
  }
  return labels;
}
