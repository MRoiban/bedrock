import { useRef, useState } from "react";
import { useUpload } from "bedrock/react";
import type { PebbleConfig, BucketNames, FileMetadata } from "bedrock";
import { Button } from "@mroiban/onyx/button";
import { Progress } from "@mroiban/onyx/progress";
import { Icon } from "@mroiban/onyx/icon";

export interface UploadButtonProps<P extends PebbleConfig> {
  bucket: BucketNames<P>;
  onUpload: (file: FileMetadata) => void | Promise<void>;
  onError?: (error: unknown) => void;
  onUploadingChange?: (uploading: boolean) => void;
  accept?: string;
  disabled?: boolean;
  label?: string;
}
export function UploadButton<P extends PebbleConfig>({ bucket, onUpload, onError, onUploadingChange, accept, disabled, label = "Attach file" }: UploadButtonProps<P>) {
  const input = useRef<HTMLInputElement>(null);
  const { upload, progress, isUploading, error } = useUpload<P>(bucket);
  const [callbackError, setCallbackError] = useState<string>();
  const [pending, setPending] = useState<FileMetadata>();
  const [attaching, setAttaching] = useState(false);
  async function choose(file?: File) {
    setCallbackError(undefined); onUploadingChange?.(true);
    try {
      const stored = file ? await upload(file) : pending;
      if (!stored) return;
      setPending(stored);
      setAttaching(true);
      await onUpload(stored);
      setPending(undefined);
    }
    catch (cause) { setCallbackError(cause instanceof Error ? cause.message : "Upload failed."); onError?.(cause); }
    finally { setAttaching(false); onUploadingChange?.(false); if (input.current) input.current.value = ""; }
  }
  return <div className="bedrock-upload">
    <input ref={input} type="file" hidden accept={accept} disabled={disabled || isUploading || attaching} onChange={event => { const file = event.currentTarget.files?.[0]; if (file) void choose(file); }} />
    <Button type="button" variant="outline" disabled={disabled || isUploading || attaching} onClick={() => pending ? void choose() : input.current?.click()}><Icon name="attach" />{attaching ? "Attaching…" : pending ? "Retry attachment" : isUploading ? `Uploading ${Math.round(progress * 100)}%` : label}</Button>
    {isUploading && <Progress value={progress * 100} aria-label="Upload progress" />}
    {(error || callbackError) && <p role="alert" className="bedrock-error">{pending && "File uploaded. Attachment failed. "}{error?.message || callbackError}</p>}
  </div>;
}
