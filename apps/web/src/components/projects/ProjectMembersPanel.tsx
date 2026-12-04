import {
  type AddProjectMemberInput,
  addProjectMemberSchema,
  PROJECT_ROLES,
  type ProjectDetailDTO,
  type ProjectRole,
} from '@shipit/shared';
import { Trash2, UserPlus } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import {
  useAddProjectMember,
  useRemoveProjectMember,
  useUpdateProjectMemberRole,
} from '../../hooks/useProjects';
import { ApiClientError } from '../../lib/api';
import { Button } from '../ui/Button';
import { Card, CardHeader } from '../ui/Card';
import { Input } from '../ui/Input';
import { RoleBadge } from './RoleBadge';

interface ProjectMembersPanelProps {
  project: ProjectDetailDTO;
}

export function ProjectMembersPanel({ project }: ProjectMembersPanelProps) {
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<ProjectRole>('DEVELOPER');
  const [formError, setFormError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const addMutation = useAddProjectMember(project.id);
  const updateRoleMutation = useUpdateProjectMemberRole(project.id);
  const removeMutation = useRemoveProjectMember(project.id);

  const canManageMembers =
    project.currentUserRole === 'OWNER' || project.currentUserRole === 'ADMIN';
  const isOwner = project.currentUserRole === 'OWNER';

  const assignableRoles: ProjectRole[] = isOwner
    ? [...PROJECT_ROLES]
    : ['ADMIN', 'DEVELOPER', 'VIEWER'];

  function handleAddMember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(null);
    setActionError(null);

    const parsed = addProjectMemberSchema.safeParse({ email, role });
    if (!parsed.success) {
      setFormError(parsed.error.issues[0]?.message ?? 'Invalid member input');
      return;
    }

    const payload: AddProjectMemberInput = parsed.data;
    addMutation.mutate(payload, {
      onSuccess: () => {
        setEmail('');
        setRole('DEVELOPER');
      },
      onError: (err) => {
        setFormError(err instanceof ApiClientError ? err.message : 'Failed to add member');
      },
    });
  }

  function handleRoleChange(memberUserId: string, nextRole: ProjectRole) {
    setActionError(null);
    updateRoleMutation.mutate(
      { memberUserId, role: nextRole },
      {
        onError: (err) => {
          setActionError(
            err instanceof ApiClientError ? err.message : 'Failed to update member role',
          );
        },
      },
    );
  }

  function handleRemoveMember(memberUserId: string) {
    setActionError(null);
    removeMutation.mutate(memberUserId, {
      onError: (err) => {
        setActionError(err instanceof ApiClientError ? err.message : 'Failed to remove member');
      },
    });
  }

  return (
    <Card>
      <CardHeader
        title="Project Members & RBAC"
        description="Role-based access control enforced on every server operation."
        action={
          <span className="font-mono text-xs text-zinc-400">
            {project.members.length} {project.members.length === 1 ? 'member' : 'members'}
          </span>
        }
      />

      {canManageMembers ? (
        <form
          onSubmit={handleAddMember}
          className="mb-5 grid gap-3 rounded-md border border-border-subtle bg-canvas p-4 sm:grid-cols-[1fr_160px_auto] sm:items-end"
          noValidate
        >
          <Input
            label="Add Registered User by Email"
            type="email"
            placeholder="teammate@shipit.local"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />

          <div className="space-y-1.5">
            <label
              htmlFor="add-member-role"
              className="block text-xs font-medium uppercase tracking-wider text-zinc-400"
            >
              Role
            </label>
            <select
              id="add-member-role"
              value={role}
              onChange={(e) => setRole(e.target.value as ProjectRole)}
              className="block h-[38px] w-full rounded-md border border-border bg-surface px-3 text-sm text-zinc-100 focus:border-sky-500/60 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
            >
              {assignableRoles.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>

          <Button type="submit" isLoading={addMutation.isPending}>
            <UserPlus className="h-3.5 w-3.5" />
            Add Member
          </Button>

          {formError ? (
            <p className="text-xs text-rose-400 sm:col-span-3">{formError}</p>
          ) : null}
        </form>
      ) : null}

      {actionError ? (
        <div className="mb-4 rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
          {actionError}
        </div>
      ) : null}

      <div className="divide-y divide-border-subtle">
        {project.members.map((member) => {
          const canModifyTarget =
            canManageMembers && (isOwner || member.role !== 'OWNER');

          return (
            <div
              key={member.id}
              className="flex flex-col gap-3 py-3 first:pt-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
            >
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <p className="truncate text-sm font-medium text-zinc-100">{member.user.name}</p>
                  <RoleBadge role={member.role} />
                </div>
                <p className="truncate font-mono text-xs text-zinc-500">{member.user.email}</p>
              </div>

              {canModifyTarget ? (
                <div className="flex items-center gap-2">
                  <select
                    aria-label={`Role for ${member.user.email}`}
                    value={member.role}
                    disabled={updateRoleMutation.isPending}
                    onChange={(e) =>
                      handleRoleChange(member.userId, e.target.value as ProjectRole)
                    }
                    className="h-8 rounded-md border border-border bg-canvas px-2.5 font-mono text-xs text-zinc-200 focus:border-sky-500/60 focus:outline-none"
                  >
                    {assignableRoles.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>

                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={removeMutation.isPending}
                    onClick={() => handleRemoveMember(member.userId)}
                    aria-label={`Remove ${member.user.email}`}
                    className="text-zinc-400 hover:text-rose-300"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </Card>
  );
}
