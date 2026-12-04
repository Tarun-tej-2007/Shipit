import { type ProjectDetailDTO, type UpdateProjectInput, updateProjectSchema } from '@shipit/shared';
import { type FormEvent, useEffect, useState } from 'react';
import { useUpdateProject } from '../../hooks/useProjects';
import { ApiClientError } from '../../lib/api';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { Modal } from '../ui/Modal';

interface EditProjectDialogProps {
  open: boolean;
  project: ProjectDetailDTO;
  onClose: () => void;
}

export function EditProjectDialog({ open, project, onClose }: EditProjectDialogProps) {
  const [name, setName] = useState(project.name);
  const [slug, setSlug] = useState(project.slug);
  const [description, setDescription] = useState(project.description ?? '');
  const [defaultBranch, setDefaultBranch] = useState(project.defaultBranch);
  const [fieldErrors, setFieldErrors] = useState<
    Partial<Record<keyof UpdateProjectInput | 'form', string>>
  >({});

  const updateMutation = useUpdateProject(project.id);
  const { reset: resetMutation } = updateMutation;

  useEffect(() => {
    if (open) {
      setName(project.name);
      setSlug(project.slug);
      setDescription(project.description ?? '');
      setDefaultBranch(project.defaultBranch);
      setFieldErrors({});
      resetMutation();
    }
  }, [open, project, resetMutation]);

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setFieldErrors({});

    const candidate: UpdateProjectInput = {};
    if (name.trim() !== project.name) candidate.name = name.trim();
    if (slug.trim() !== project.slug) candidate.slug = slug.trim();
    const normalizedDesc = description.trim() === '' ? null : description.trim();
    if (normalizedDesc !== project.description) candidate.description = normalizedDesc;
    if (defaultBranch.trim() !== project.defaultBranch) {
      candidate.defaultBranch = defaultBranch.trim();
    }

    const parsed = updateProjectSchema.safeParse(candidate);
    if (!parsed.success) {
      const nextErrors: Partial<Record<keyof UpdateProjectInput | 'form', string>> = {};
      for (const issue of parsed.error.issues) {
        const key = (issue.path[0] as keyof UpdateProjectInput | undefined) ?? 'form';
        if (!nextErrors[key]) {
          nextErrors[key] = issue.message;
        }
      }
      setFieldErrors(nextErrors);
      return;
    }

    updateMutation.mutate(parsed.data, {
      onSuccess: () => {
        onClose();
      },
    });
  }

  const errorMessage =
    fieldErrors.form ??
    (updateMutation.error instanceof ApiClientError
      ? updateMutation.error.message
      : updateMutation.error
        ? 'Failed to update project'
        : null);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Edit Project Configuration"
      description="Update project metadata, slug, or default branch."
    >
      <form onSubmit={handleSubmit} className="space-y-4" noValidate>
        <Input
          label="Project Name"
          value={name}
          onChange={(e) => setName(e.target.value)}
          error={fieldErrors.name}
        />

        <Input
          label="Slug"
          value={slug}
          onChange={(e) => setSlug(e.target.value)}
          error={fieldErrors.slug}
          className="font-mono"
        />

        <div className="space-y-1.5">
          <label
            htmlFor="edit-project-description"
            className="block text-xs font-medium uppercase tracking-wider text-zinc-400"
          >
            Description
          </label>
          <textarea
            id="edit-project-description"
            rows={3}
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
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" isLoading={updateMutation.isPending}>
            Save Changes
          </Button>
        </div>
      </form>
    </Modal>
  );
}
