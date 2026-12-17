import type {
  AddProjectMemberInput,
  ArchiveProjectResponse,
  CreateProjectInput,
  ListProjectsQuery,
  MessageResponse,
  PaginatedProjectsResponse,
  ProjectDetailDTO,
  ProjectGitHubConnectionDTO,
  ProjectGitHubRepositoryConnectionDTO,
  ProjectGitHubRepositorySyncResponseDTO,
  ProjectMemberDTO,
  UpdateProjectInput,
  UpdateProjectMemberRoleInput,
} from '@shipit/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useAuth } from '../context/AuthContext';

export const projectQueryKeys = {
  all: ['projects'] as const,
  list: (params: ListProjectsQuery) => ['projects', 'list', params] as const,
  detail: (projectId: string) => ['projects', 'detail', projectId] as const,
  githubConnection: (projectId: string) => ['projects', 'github', 'connection', projectId] as const,
  githubRepository: (projectId: string) => ['projects', 'github', 'repository', projectId] as const,
};

export function useProjectsList(params: ListProjectsQuery) {
  const { authedRequest, user } = useAuth();

  return useQuery({
    queryKey: projectQueryKeys.list(params),
    enabled: Boolean(user),
    queryFn: () => {
      const searchParams = new URLSearchParams({
        page: String(params.page),
        limit: String(params.limit),
      });
      if (params.search && params.search.trim().length > 0) {
        searchParams.set('search', params.search.trim());
      }
      return authedRequest<PaginatedProjectsResponse>(`/projects?${searchParams.toString()}`);
    },
  });
}

export function useProjectDetail(projectId: string) {
  const { authedRequest, user } = useAuth();

  return useQuery({
    queryKey: projectQueryKeys.detail(projectId),
    enabled: Boolean(user && projectId),
    queryFn: () => authedRequest<ProjectDetailDTO>(`/projects/${projectId}`),
    retry: false,
  });
}

export function useCreateProject() {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: CreateProjectInput) =>
      authedRequest<ProjectDetailDTO>('/projects', {
        method: 'POST',
        body: input,
      }),
    onSuccess: (created) => {
      queryClient.setQueryData(projectQueryKeys.detail(created.id), created);
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.all });
    },
  });
}

export function useUpdateProject(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: UpdateProjectInput) =>
      authedRequest<ProjectDetailDTO>(`/projects/${projectId}`, {
        method: 'PATCH',
        body: input,
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(projectQueryKeys.detail(projectId), updated);
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.all });
    },
  });
}

export function useArchiveProject(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () =>
      authedRequest<ArchiveProjectResponse>(`/projects/${projectId}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      queryClient.removeQueries({ queryKey: projectQueryKeys.detail(projectId) });
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.all });
    },
  });
}

export function useAddProjectMember(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: AddProjectMemberInput) =>
      authedRequest<ProjectMemberDTO>(`/projects/${projectId}/members`, {
        method: 'POST',
        body: input,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.detail(projectId) });
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.all });
    },
  });
}

export function useUpdateProjectMemberRole(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      memberUserId,
      role,
    }: {
      memberUserId: string;
      role: UpdateProjectMemberRoleInput['role'];
    }) =>
      authedRequest<ProjectMemberDTO>(`/projects/${projectId}/members/${memberUserId}`, {
        method: 'PATCH',
        body: { role },
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.detail(projectId) });
    },
  });
}

export function useRemoveProjectMember(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (memberUserId: string) =>
      authedRequest<MessageResponse>(`/projects/${projectId}/members/${memberUserId}`, {
        method: 'DELETE',
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.detail(projectId) });
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.all });
    },
  });
}

export function useProjectGitHubConnection(projectId: string) {
  const { authedRequest, user } = useAuth();

  return useQuery({
    queryKey: projectQueryKeys.githubConnection(projectId),
    enabled: Boolean(user && projectId),
    queryFn: () => authedRequest<ProjectGitHubConnectionDTO>(`/projects/${projectId}/github`),
    retry: false,
  });
}

export function useProjectGitHubRepository(projectId: string) {
  const { authedRequest, user } = useAuth();

  return useQuery({
    queryKey: projectQueryKeys.githubRepository(projectId),
    enabled: Boolean(user && projectId),
    queryFn: () =>
      authedRequest<ProjectGitHubRepositoryConnectionDTO>(`/projects/${projectId}/github/repository`),
    retry: false,
  });
}

export function useSyncProjectGitHubRepository(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () =>
      authedRequest<ProjectGitHubRepositorySyncResponseDTO>(
        `/projects/${projectId}/github/repository/sync`,
        {
          method: 'POST',
          body: {},
        },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: projectQueryKeys.githubRepository(projectId),
      });
    },
    onError: () => {
      void queryClient.invalidateQueries({
        queryKey: projectQueryKeys.githubRepository(projectId),
      });
    },
  });
}
