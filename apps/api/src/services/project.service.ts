import crypto from 'node:crypto';
import type {
  AddProjectMemberInput,
  ArchiveProjectResponse,
  CreateProjectInput,
  ListProjectsQuery,
  PaginatedProjectsResponse,
  PaginationMeta,
  ProjectDetailDTO,
  ProjectMemberDTO,
  ProjectRole,
  ProjectSummaryDTO,
  UpdateProjectInput,
  UpdateProjectMemberRoleInput,
} from '@shipit/shared';
import {
  type ProjectListRecord,
  type ProjectMemberWithUser,
  projectRepository,
  type ProjectWithMembers,
} from '../repositories/project.repository.js';
import { projectMemberRepository } from '../repositories/projectMember.repository.js';
import { userRepository } from '../repositories/user.repository.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../utils/errors.js';

function slugifyName(name: string): string {
  const normalized = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);

  if (normalized.length >= 2) {
    return normalized;
  }

  return `project-${crypto.randomBytes(2).toString('hex')}`;
}

function toMemberDTO(member: ProjectMemberWithUser): ProjectMemberDTO {
  return {
    id: member.id,
    projectId: member.projectId,
    userId: member.userId,
    role: member.role,
    user: {
      id: member.user.id,
      email: member.user.email,
      name: member.user.name,
    },
    createdAt: member.createdAt.toISOString(),
    updatedAt: member.updatedAt.toISOString(),
  };
}

function toProjectDetailDTO(
  project: ProjectWithMembers,
  currentUserRole: ProjectRole,
): ProjectDetailDTO {
  return {
    id: project.id,
    name: project.name,
    slug: project.slug,
    description: project.description,
    defaultBranch: project.defaultBranch,
    ownerId: project.ownerId,
    currentUserRole,
    members: project.members.map(toMemberDTO),
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
  };
}

function toProjectSummaryDTO(project: ProjectListRecord): ProjectSummaryDTO {
  const currentUserRole = project.members[0]?.role ?? 'VIEWER';
  return {
    id: project.id,
    name: project.name,
    slug: project.slug,
    description: project.description,
    defaultBranch: project.defaultBranch,
    ownerId: project.ownerId,
    currentUserRole,
    memberCount: project._count.members,
    createdAt: project.createdAt.toISOString(),
    updatedAt: project.updatedAt.toISOString(),
  };
}

function buildPaginationMeta(page: number, limit: number, total: number): PaginationMeta {
  const totalPages = total === 0 ? 1 : Math.ceil(total / limit);
  return {
    page,
    limit,
    total,
    totalPages,
    hasNextPage: page < totalPages,
    hasPreviousPage: page > 1,
  };
}

export const projectService = {
  async createProject(userId: string, input: CreateProjectInput): Promise<ProjectDetailDTO> {
    let resolvedSlug: string;

    if (input.slug) {
      const existingBySlug = await projectRepository.findBySlug(input.slug);
      if (existingBySlug) {
        throw new ConflictError(
          `Project slug '${input.slug}' is already in use`,
          'PROJECT_SLUG_CONFLICT',
        );
      }
      resolvedSlug = input.slug;
    } else {
      const baseSlug = slugifyName(input.name);
      const existingBySlug = await projectRepository.findBySlug(baseSlug);
      resolvedSlug = existingBySlug
        ? `${baseSlug.slice(0, 56)}-${crypto.randomBytes(3).toString('hex')}`
        : baseSlug;
    }

    const project = await projectRepository.createWithOwner({
      name: input.name,
      slug: resolvedSlug,
      description: input.description ?? null,
      defaultBranch: input.defaultBranch,
      ownerId: userId,
    });

    return toProjectDetailDTO(project, 'OWNER');
  },

  async listProjects(userId: string, query: ListProjectsQuery): Promise<PaginatedProjectsResponse> {
    const { items, total } = await projectRepository.findAccessiblePaginated({
      userId,
      page: query.page,
      limit: query.limit,
      search: query.search,
    });

    return {
      items: items.map(toProjectSummaryDTO),
      pagination: buildPaginationMeta(query.page, query.limit, total),
    };
  },

  async getProjectById(projectId: string, currentUserRole: ProjectRole): Promise<ProjectDetailDTO> {
    const project = await projectRepository.findActiveDetailById(projectId);
    if (!project) {
      throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
    }
    return toProjectDetailDTO(project, currentUserRole);
  },

  async updateProject(
    projectId: string,
    currentUserRole: ProjectRole,
    input: UpdateProjectInput,
  ): Promise<ProjectDetailDTO> {
    if (input.slug !== undefined) {
      const existingBySlug = await projectRepository.findBySlug(input.slug);
      if (existingBySlug && existingBySlug.id !== projectId) {
        throw new ConflictError(
          `Project slug '${input.slug}' is already in use`,
          'PROJECT_SLUG_CONFLICT',
        );
      }
    }

    const updated = await projectRepository.updateActive(projectId, {
      name: input.name,
      slug: input.slug,
      description: input.description,
      defaultBranch: input.defaultBranch,
    });

    if (!updated) {
      throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
    }

    return toProjectDetailDTO(updated, currentUserRole);
  },

  async archiveProject(projectId: string): Promise<ArchiveProjectResponse> {
    const archived = await projectRepository.archiveActive(projectId);
    if (!archived) {
      throw new NotFoundError('Project not found', 'PROJECT_NOT_FOUND');
    }

    return {
      id: archived.id,
      slug: archived.slug,
      archivedAt: archived.archivedAt.toISOString(),
      message: 'Project archived successfully',
    };
  },

  async listMembers(projectId: string): Promise<ProjectMemberDTO[]> {
    const members = await projectMemberRepository.listByProjectId(projectId);
    return members.map(toMemberDTO);
  },

  async addMember(
    projectId: string,
    actorRole: ProjectRole,
    input: AddProjectMemberInput,
  ): Promise<ProjectMemberDTO> {
    if (actorRole === 'ADMIN' && input.role === 'OWNER') {
      throw new ForbiddenError(
        'Admins cannot assign the OWNER role',
        'FORBIDDEN_ROLE_ESCALATION',
      );
    }

    const user = await userRepository.findByEmail(input.email);
    if (!user || !user.isActive) {
      throw new NotFoundError('No active user found with that email', 'USER_NOT_FOUND');
    }

    const existingMembership = await projectMemberRepository.findMembership(projectId, user.id);
    if (existingMembership) {
      throw new ConflictError(
        'User is already a member of this project',
        'MEMBER_ALREADY_EXISTS',
      );
    }

    const created = await projectMemberRepository.addMember(projectId, user.id, input.role);
    return toMemberDTO(created);
  },

  async updateMemberRole(
    projectId: string,
    targetUserId: string,
    actorRole: ProjectRole,
    input: UpdateProjectMemberRoleInput,
  ): Promise<ProjectMemberDTO> {
    const updated = await projectMemberRepository.updateRoleSafely({
      projectId,
      targetUserId,
      nextRole: input.role,
      actorRole,
    });
    return toMemberDTO(updated);
  },

  async removeMember(
    projectId: string,
    targetUserId: string,
    actorRole: ProjectRole,
  ): Promise<void> {
    await projectMemberRepository.removeMemberSafely({
      projectId,
      targetUserId,
      actorRole,
    });
  },
};
