import { LOADING_WHEEL_PATH } from "./loading-wheel-path";

/** Turns while the agent works. Takes its colour from the text around it. */
export function LoadingWheel() {
  return (
    <svg aria-hidden="true" className="loading-wheel" fill="none" viewBox="0 0 512 512">
      <path d={LOADING_WHEEL_PATH} fill="currentColor" fillRule="evenodd" />
    </svg>
  );
}
