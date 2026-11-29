/** A small speech bubble, for the discussion buttons. Takes the colour of the surrounding text. */
export function ChatBubbleIcon() {
  return (
    <svg
      className="icon-bubble"
      viewBox="0 0 24 24"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-7l-5 4v-4H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" />
    </svg>
  );
}

/** A party popper, for finishing a challenge. Takes the colour of the surrounding text. */
export function CelebrateIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      className="icon-celebrate"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d="M4 21 8 9l7 7-11 5z" />
      <path d="M8.5 13.5 12 17" />
      <path d="M13 5v2M19 4l-1.4 1.4M20 10h-2M15.5 9.5 18 7" />
      <circle cx="10.5" cy="4.5" r="0.6" />
      <circle cx="20.5" cy="14.5" r="0.6" />
    </svg>
  );
}
