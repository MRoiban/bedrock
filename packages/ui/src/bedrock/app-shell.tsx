import { useId, type HTMLAttributes, type ReactNode } from "react";
import { Icon } from "@mroiban/onyx/icon";

export interface AppShellProps extends Omit<HTMLAttributes<HTMLDivElement>, "dangerouslySetInnerHTML"> {
  name: string;
  userMenu?: ReactNode;
}

export function AppShell({ name, userMenu, children, className, ...props }: AppShellProps) {
  const content = useId();
  return <div {...props} className={className ? `bedrock-app ${className}` : "bedrock-app"}>
    <a className="bedrock-skip" href={`#${content}`}>Skip to content</a>
    <header className="bedrock-header">
      <a className="bedrock-brand" href="/" aria-label={`${name} home`}><Icon name="circle-filled" /><span>{name}</span></a>
      {userMenu}
    </header>
    <main className="bedrock-content" id={content} tabIndex={-1}>{children}</main>
    <footer className="bedrock-footer">A little space on your personal cloud.</footer>
  </div>;
}
