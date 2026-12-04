import { type CreateProjectInput, createProjectSchema } from '@shipit/shared';
import { type FormEvent, useState } from 'react';
import { useCreateProject } from '../../hooks/useProjects';
import { ApiClientError } from '../../lib/api';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { Modal } from '../ui/Modal';

interface CreateProjectDialogProps {
  open: boolean;
  onClose: () => void;
  onCreated?: (projectId: string) => void;
}

function previewSlug(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);
}

export function CreateProjectDialog({ open, onClose, onCreated }: CreateProjectDialogProps) {
  const [name, setName] = useState('');
  const [slug, setSlug] = useState('');
  const [description, setDescription] = useState('');
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<keyof CreateProjectInput, string>>
  >({});

  const createMutation = useCreateProject();

  function resetAndClose() {
    setName('');
    setSlug('');
    setDescription('');
    setDefaultBranch('main');
    setFieldErrors({});
    createMutation.reset();
    onClose();
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});

    const parsed = createProjectSchema.safeParse({
      name,
      slug,
      description,
      defaultBranch,
    });

    if (!parsed.success) {
      const nextErrors: Partial<Record<keyof CreateProjectInput, string>> = {};
      for (const issue of parsed.error.issues) {
        const key = issue.path[0] as keyof CreateProjectInput | undefined;
        if (key && !nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      return;
    }

    createMutation.mutate(parsed.data, {
      onSuccess: (created) => {
        resetAndClose();
        onCreated?.(created.id);
      },
    });
  }

  const errorMessage =
    createMutation.error instanceof ApiClientError
      ? createMutation.error.message
      : createMutation.error
        ? 'Failed to create project'
        : null;

  const slugHint = slug.trim()
    ? undefined
    : name.trim()
      ? `Auto-generated slug: ${previewSlug(name) || 'project'}`
      : 'Optional lowercase identifier (auto-generated from name if left blank).';

  return (
    <Modal
      open={open}
      onClose={resetAndClose}
      title="Create New Project"
      description="Provision a deployment project. You will be assigned as project OWNER."
    >
      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <Input
          label="Project Name"
          placeholder="Billing Service"
          value={name}
          onChange={(e) => setName(e.target.value)}
          error={fieldErrors.name}
          autoFocus
        />

        <Input
          label="Slug (Optional)"
          placeholder="billing-service"
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
          error={fieldErrors.slug}
          hint={slugHint}
          className="font-mono"
        />

        <div className="space-y-1.5">
          <label
            htmlFor="create-project-description"
            className="block text-xs font-medium uppercase tracking-wider text-zinc-400"
          >
            Description (Optional)
          </label>
          <textarea
            id="create-project-description"
            rows={3}
            placeholder="Core invoicing API and webhook worker..."
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            className="block w-full rounded-md border border-border bg-canvas px-3 py-2 text-sm text-zinc-100 placeholder:text-zinc-600 focus:border-sky-500/60 focus:outline-none focus:ring-2 focus:ring-sky-500/40"
          />
          {fieldErrors.description ? (
            <p className="text-xs text-rose-400">{fieldErrors.description}</p>
          ) : null}
        </div>

        <Input
          label="Default Branch"
          placeholder="main"
          value={defaultBranch}
          onChange={(e) => setDefaultBranch(e.target.value)}
          error={fieldErrors.defaultBranch}
          className="font-mono"
        />

        {errorMessage ? (
          <div className="rounded-md border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
            {errorMessage}
          </div>
        ) : null}

        <div className="flex items-center justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" onClick={resetAndClose}>
            Cancel
          </Button>
          <Button type="submit" isLoading={createMutation.isPending}>
            Create Project
          </Button>
        </div>
      </form>
    </Modal>
  );
}
