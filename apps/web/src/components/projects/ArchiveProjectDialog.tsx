import type { ProjectDetailDTO } from '@shipit/shared';
import { type FormEvent, useEffect, useState } from 'react';
import { useArchiveProject } from '../../hooks/useProjects';
import { ApiClientError } from '../../lib/api';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';
import { Modal } from '../ui/Modal';

interface ArchiveProjectDialogProps {
  open: boolean;
  project: ProjectDetailDTO;
  onClose: () => void;
  onArchived: () => void;
}

export function ArchiveProjectDialog({
  open,
  project,
  onClose,
  onArchived,
}: ArchiveProjectDialogProps) {
  const [confirmSlug, setConfirmSlug] = useState('');
  const archiveMutation = useArchiveProject(project.id);
  const { reset: resetMutation } = archiveMutation;

  useEffect(() => {
    if (open) {
      setConfirmSlug('');
      resetMutation();
    }
  }, [open, project.id, resetMutation]);

  const slugMatches = confirmSlug.trim() === project.slug;

  function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!slugMatches) {
      return;
    }

    archiveMutation.mutate(undefined, {
      onSuccess: () => {
        onClose();
        onArchived();
      },
    });
  }

  const errorMessage =
    archiveMutation.error instanceof ApiClientError
      ? archiveMutation.error.message
      : archiveMutation.error
        ? 'Failed to archive project'
        : null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Archive Project"
      description="Archiving removes this project from active workspaces while preserving audit history."
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="rounded-md border border-rose-500/30 bg-rose-500/10 p-3 text-xs text-rose-200">
          This action is restricted to project owners. To confirm, type{' '}
          <span className="font-mono font-semibold text-rose-100">{project.slug}</span> below.
        </div>

        <Input
          label="Confirm Project Slug"
          placeholder={project.slug}
          value={confirmSlug}
          onChange={(e) => setConfirmSlug(e.target.value)}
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
          <Button
            type="submit"
            variant="danger"
            disabled={!slugMatches}
            isLoading={archiveMutation.isPending}
          >
            Archive Project
          </Button>
        </div>
      </form>
    </Modal>
  );
}
