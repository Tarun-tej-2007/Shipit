import type { ProjectRole } from '@shipit/shared';
import { Badge } from '../ui/Badge';

const roleTones: Record<ProjectRole, 'info' | 'success' | 'warning' | 'neutral'> = {
  OWNER: 'info',
  ADMIN: 'success',
  DEVELOPER: 'warning',
  VIEWER: 'neutral',
};

export function RoleBadge({ role }: { role: ProjectRole }) {
  return <Badge tone={roleTones[role]}>{role}</Badge>;
}
