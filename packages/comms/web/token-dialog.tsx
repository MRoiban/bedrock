import { useState, type ReactNode } from "react";
import { Button, Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Field, FieldDescription, Input, Label } from "@bedrock/ui";

/** Shown once after register/rotate: the raw token is never retrievable again. */
export function TokenDialog({ token, name, onClose, secretHint }: { token: string | null; name: string; onClose: () => void; secretHint?: ReactNode }) {
  const [copied, setCopied] = useState(false);
  return <Dialog open={!!token} onOpenChange={open => { if (!open) { setCopied(false); onClose(); } }}>
    <DialogContent>
      <DialogHeader><DialogTitle>Token for {name}</DialogTitle><DialogDescription>Copy it now. You won't see this token again.</DialogDescription></DialogHeader>
      <Field><Label>Token</Label><Input readOnly value={token ?? ""} onFocus={event => event.currentTarget.select()} />
        <FieldDescription>{secretHint ?? <>Store it in the client's secrets, e.g. <code>bedrock secrets set {name} COMMS_TOKEN</code>.</>}</FieldDescription></Field>
      <DialogFooter>
        <Button variant="secondary" onClick={() => { void navigator.clipboard.writeText(token ?? "").then(() => setCopied(true)); }}>{copied ? "Copied" : "Copy"}</Button>
        <DialogClose asChild><Button>Done</Button></DialogClose>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
