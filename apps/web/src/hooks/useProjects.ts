import type {
  AddProjectMemberInput,
  ArchiveProjectResponse,
  CancelProjectDeploymentInput,
  CreateEnvironmentVariableInput,
  CreateProjectDeploymentInput,
  CreateProjectEnvironmentInput,
  CreateProjectInput,
  DeploymentDTO,
  DeploymentStatus,
  EnvironmentVariableDTO,
  ListDeploymentEventsQuery,
  ListProjectDeploymentsQuery,
  ListProjectsQuery,
  MessageResponse,
  PaginatedDeploymentEventsResponse,
  PaginatedDeploymentsResponse,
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
  deployments: (projectId: string, params: Partial<ListProjectDeploymentsQuery>) =>
    ['projects', 'deployments', projectId, params] as const,
  deploymentDetail: (projectId: string, deploymentId: string) =>
    ['projects', 'deployments', projectId, 'detail', deploymentId] as const,
  deploymentEvents: (
    projectId: string,
    deploymentId: string,
    params: Partial<ListDeploymentEventsQuery> = {},
  ) => ['projects', 'deployments', projectId, 'events', deploymentId, params] as const,
};

const ACTIVE_DEPLOYMENT_STATUSES = new Set<DeploymentStatus>([
  'QUEUED',
  'CLAIMED',
  'RUNNING',
  'CANCELLING',
]);

export function isNonTerminalDeploymentStatus(status: DeploymentStatus | undefined): boolean {
  return status !== undefined && ACTIVE_DEPLOYMENT_STATUSES.has(status);
}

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

export function useProjectDeployments(
  projectId: string,
  params: Partial<ListProjectDeploymentsQuery> = {},
) {
  const { authedRequest } = useAuth();
  const page = params.page ?? 1;
  const limit = params.limit ?? 10;

  return useQuery({
    queryKey: projectQueryKeys.deployments(projectId, {
      page,
      limit,
      environmentId: params.environmentId,
      status: params.status,
    }),
    queryFn: () => {
      const search = new URLSearchParams();
      search.set('page', String(page));
      search.set('limit', String(limit));
      if (params.environmentId) {
        search.set('environmentId', params.environmentId);
      }
      if (params.status) {
        search.set('status', params.status);
      }
      return authedRequest<PaginatedDeploymentsResponse>(
        `/projects/${projectId}/deployments?${search.toString()}`,
      );
    },
    enabled: Boolean(projectId),
    refetchInterval: (query) => {
      const hasActive = query.state.data?.items.some((d) =>
        isNonTerminalDeploymentStatus(d.status),
      );
      return hasActive ? 3000 : false;
    },
  });
}

export function useProjectDeploymentDetail(projectId: string, deploymentId: string | null) {
  const { authedRequest } = useAuth();

  return useQuery({
    queryKey: projectQueryKeys.deploymentDetail(projectId, deploymentId ?? 'none'),
    queryFn: () =>
      authedRequest<DeploymentDTO>(`/projects/${projectId}/deployments/${deploymentId}`),
    enabled: Boolean(projectId) && Boolean(deploymentId),
    refetchInterval: (query) =>
      isNonTerminalDeploymentStatus(query.state.data?.status) ? 3000 : false,
  });
}

export function useProjectDeploymentEvents(
  projectId: string,
  deploymentId: string | null,
  params: Partial<ListDeploymentEventsQuery> = {},
  isDeploymentActive = false,
) {
  const { authedRequest } = useAuth();
  const page = params.page ?? 1;
  const limit = params.limit ?? 50;

  return useQuery({
    queryKey: projectQueryKeys.deploymentEvents(projectId, deploymentId ?? 'none', {
      page,
      limit,
    }),
    queryFn: () =>
      authedRequest<PaginatedDeploymentEventsResponse>(
        `/projects/${projectId}/deployments/${deploymentId}/events?page=${page}&limit=${limit}`,
      ),
    enabled: Boolean(projectId) && Boolean(deploymentId),
    refetchInterval: isDeploymentActive ? 3000 : false,
  });
}

export function useCreateProjectDeployment(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (input: CreateProjectDeploymentInput) =>
      authedRequest<DeploymentDTO>(`/projects/${projectId}/deployments`, {
        method: 'POST',
        body: input,
      }),
    onSuccess: (created) => {
      queryClient.setQueryData(projectQueryKeys.deploymentDetail(projectId, created.id), created);
      void queryClient.invalidateQueries({
        queryKey: ['projects', 'deployments', projectId],
      });
    },
  });
}

export function useCancelProjectDeployment(projectId: string) {
  const { authedRequest } = useAuth();
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({
      deploymentId,
      input,
    }: {
      deploymentId: string;
      input?: CancelProjectDeploymentInput;
    }) =>
      authedRequest<DeploymentDTO>(`/projects/${projectId}/deployments/${deploymentId}/cancel`, {
        method: 'POST',
        body: input ?? {},
      }),
    onSuccess: (updated) => {
      queryClient.setQueryData(projectQueryKeys.deploymentDetail(projectId, updated.id), updated);
      void queryClient.invalidateQueries({
        queryKey: ['projects', 'deployments', projectId],
      });
    },
  });
}

export function useDownloadDeploymentArtifact(projectId: string) {
  const { authedDownload } = useAuth();

  return useMutation({
    mutationFn: async (deploymentId: string) => {
      const downloaded = await authedDownload(
        `/projects/${projectId}/deployments/${deploymentId}/artifact/download`,
      );
      const objectUrl = URL.createObjectURL(downloaded.blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = downloaded.filename;
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
      return downloaded.filename;
    },
  });
}
