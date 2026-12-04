import type { HealthCheckResponse } from '@shipit/shared';
import { useQuery } from '@tanstack/react-query';
import { apiRequest } from '../lib/api';

export function useHealth() {
  return useQuery({
    queryKey: ['system', 'health'],
    queryFn: () => apiRequest<HealthCheckResponse>('/health'),
    retry: false,
    refetchInterval: 30_000,
  });
}
