import { useMemo } from "react";
import qrcode from "qrcode-generator";

/** Local SVG only: the private invite URL is never sent to a QR image service. */
export function InviteQr({ url }: { url: string }) {
  const { path, size } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(url);
    qr.make();
    const modules = qr.getModuleCount();
    const cells: string[] = [];
    for (let row = 0; row < modules; row++) for (let col = 0; col < modules; col++) {
      if (qr.isDark(row, col)) cells.push(`M${col + 4},${row + 4}h1v1h-1z`);
    }
    return { path: cells.join(""), size: modules + 8 };
  }, [url]);
  return <svg className="comms-invite-qr" role="img" aria-label="Scan to open the invite link"
    viewBox={`0 0 ${size} ${size}`} width={240} height={240} shapeRendering="crispEdges">
    <rect width={size} height={size} fill="#fff" /><path d={path} fill="#000" />
  </svg>;
}
