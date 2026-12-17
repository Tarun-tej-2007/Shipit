import type {
  AddProjectMemberInput,
  ArchiveProjectResponse,
  CreateEnvironmentVariableInput,
  CreateProjectEnvironmentInput,
  CreateProjectInput,
  EnvironmentVariableDTO,
  ListProjectsQuery,
  MessageResponse,
  PaginatedProjectsResponse,
  ProjectDeploymentConfigConnectionDTO,
  ProjectDetailDTO,
  ProjectEnvironmentDTO,
  ProjectGitHubConnectionDTO,
  ProjectGitHubRepositoryConnectionDTO,
  ProjectGitHubRepositorySyncResponseDTO,
  ProjectMemberDTO,
  UpdateEnvironmentVariableInput,
  UpdateProjectDeploymentConfigInput,
  UpdateProjectEnvironmentInput,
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
  deploymentConfig: (projectId: string) => ['projects', 'deployment-config', projectId] as const,
  environments: (projectId: string) => ['projects', 'environments', projectId] as const,
  environmentVariables: (projectId: string, environmentId: string) =>
    ['projects', 'environments', projectId, environmentId, 'variables'] as const,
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

export function useProjectDeploymentConfig(projectId: string) {
  const { authedRequest } = useAuth();

  return useQuery({
    queryKey: projectQueryKeys.deploymentConfig(projectId),
    queryFn: () =>
      authedRequest<ProjectDeploymentConfigConnectionDTO>(`/projects/${projectId}/deployment-config`),
    enabled: Boolean(projectId),
  });
}

export function useUpsertProjectDeploymentConfig(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: UpdateProjectDeploymentConfigInput) =>
      authedRequest<ProjectDeploymentConfigConnectionDTO>(
        `/projects/${projectId}/deployment-config`,
        {
          method: 'PUT',
          body: input,
        },
      ),
    onSuccess: (connection) => {
      queryClient.setQueryData(projectQueryKeys.deploymentConfig(projectId), connection);
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.deploymentConfig(projectId) });
    },
  });
}

export function useProjectEnvironments(projectId: string) {
  const { authedRequest } = useAuth();

  return useQuery({
    queryKey: projectQueryKeys.environments(projectId),
    queryFn: () => authedRequest<ProjectEnvironmentDTO[]>(`/projects/${projectId}/environments`),
    enabled: Boolean(projectId),
  });
}

export function useInitDefaultEnvironments(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: () =>
      authedRequest<ProjectEnvironmentDTO[]>(`/projects/${projectId}/environments/defaults`, {
        method: 'POST',
        body: {},
      }),
    onSuccess: (environments) => {
      queryClient.setQueryData(projectQueryKeys.environments(projectId), environments);
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.environments(projectId) });
    },
  });
}

export function useCreateProjectEnvironment(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: CreateProjectEnvironmentInput) =>
      authedRequest<ProjectEnvironmentDTO>(`/projects/${projectId}/environments`, {
        method: 'POST',
        body: input,
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.environments(projectId) });
    },
  });
}

export function useUpdateProjectEnvironment(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      environmentId,
      input,
    }: {
      environmentId: string;
      input: UpdateProjectEnvironmentInput;
    }) =>
      authedRequest<ProjectEnvironmentDTO>(
        `/projects/${projectId}/environments/${environmentId}`,
        {
          method: 'PATCH',
          body: input,
        },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.environments(projectId) });
    },
  });
}

export function useDeleteProjectEnvironment(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (environmentId: string) =>
      authedRequest<MessageResponse>(`/projects/${projectId}/environments/${environmentId}`, {
        method: 'DELETE',
      }),
    onSuccess: (_data, environmentId) => {
      queryClient.removeQueries({
        queryKey: projectQueryKeys.environmentVariables(projectId, environmentId),
      });
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.environments(projectId) });
    },
  });
}

export function useEnvironmentVariables(projectId: string, environmentId: string | null) {
  const { authedRequest } = useAuth();

  return useQuery({
    queryKey: projectQueryKeys.environmentVariables(projectId, environmentId ?? 'none'),
    queryFn: () =>
      authedRequest<EnvironmentVariableDTO[]>(
        `/projects/${projectId}/environments/${environmentId}/variables`,
      ),
    enabled: Boolean(projectId) && Boolean(environmentId),
  });
}

export function useCreateEnvironmentVariable(projectId: string, environmentId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: CreateEnvironmentVariableInput) =>
      authedRequest<EnvironmentVariableDTO>(
        `/projects/${projectId}/environments/${environmentId}/variables`,
        {
          method: 'POST',
          body: input,
        },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: projectQueryKeys.environmentVariables(projectId, environmentId),
      });
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.environments(projectId) });
    },
  });
}

export function useUpdateEnvironmentVariable(projectId: string, environmentId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      variableId,
      input,
    }: {
      variableId: string;
      input: UpdateEnvironmentVariableInput;
    }) =>
      authedRequest<EnvironmentVariableDTO>(
        `/projects/${projectId}/environments/${environmentId}/variables/${variableId}`,
        {
          method: 'PATCH',
          body: input,
        },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: projectQueryKeys.environmentVariables(projectId, environmentId),
      });
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.environments(projectId) });
    },
  });
}

export function useDeleteEnvironmentVariable(projectId: string, environmentId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (variableId: string) =>
      authedRequest<MessageResponse>(
        `/projects/${projectId}/environments/${environmentId}/variables/${variableId}`,
        {
          method: 'DELETE',
        },
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: projectQueryKeys.environmentVariables(projectId, environmentId),
      });
      void queryClient.invalidateQueries({ queryKey: projectQueryKeys.environments(projectId) });
    },
  });
}
