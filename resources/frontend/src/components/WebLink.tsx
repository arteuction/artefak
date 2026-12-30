/** An address that somebody typed, as a link. Anything but a web page stays text, because it could do something when it is opened. */
export default function WebLink({ to }: { to: string }) {
    if (!/^https?:\/\//i.test(to)) return <>{to}</>;
    return <a href={to} target="_blank" rel="noopener noreferrer" className="break-all underline underline-offset-2">{to}</a>;
}
