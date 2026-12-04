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
