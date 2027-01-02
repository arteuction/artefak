import qrcode from 'qrcode-generator';

/** Address of the public site, without a slash at the end. */
export const appUrl = () => (process.env.APP_URL ?? 'https://arteuction.com').replace(/\/+$/, '');

/** Address of a page or document. Slugs may be Cyrillic. */
export const pageUrl = (path: string) => encodeURI(`${appUrl()}${path}`);

/** A stored image on the CDN, or null when no CDN is configured. */
export const cdnUrl = (key: string | null | undefined): string | null =>
  key && process.env.AWS_URL ? `${process.env.AWS_URL.replace(/\/+$/, '')}/${key.replace(/^\/+/, '')}` : null;

/** QR code of a page of the public site, as SVG. */
export function qrSvg(path: string): string {
  const qr = qrcode(0, 'M');
  qr.addData(pageUrl(path)); // the library reads ASCII only
  qr.make();
  return qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
}
