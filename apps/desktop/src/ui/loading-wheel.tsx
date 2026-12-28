import { LOADING_WHEEL_PATH } from "./loading-wheel-path";

/** Mahoraga's mark. Takes its colour from the text around it. */
export function Wheel({ className }: { readonly className?: string }) {
  return (
    <svg aria-hidden="true" className={className} fill="none" viewBox="0 0 512 512">
      <path d={LOADING_WHEEL_PATH} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}

/** Turns while the agent works. */
export function LoadingWheel() {
  return <Wheel className="loading-wheel" />;
}
