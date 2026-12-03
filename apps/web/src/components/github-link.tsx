import { GITHUB_REPO_URL } from "./nav-items";

// Header icon link to the open-source monorepo. Styled to match the theme
// toggle beside it. Deliberately static: no star-count fetch, so nothing here
// can lower the ISR window of the root layout it renders in.
export function GitHubLink() {
  return (
    <a
      href={GITHUB_REPO_URL}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Releases Index on GitHub"
      title="GitHub"
      className="inline-flex h-9 w-9 items-center justify-center rounded-md text-stone-400 transition-[color,background-color,transform] hover:bg-stone-100 hover:text-stone-600 active:scale-[0.96] dark:text-stone-500 dark:hover:bg-stone-800 dark:hover:text-stone-300"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" className="h-[18px] w-[18px] fill-current">
        <path d="M12 .5C5.73.5.5 5.73.5 12c0 5.08 3.29 9.39 7.86 10.91.58.11.79-.25.79-.56 0-.27-.01-1-.02-1.96-3.2.7-3.87-1.54-3.87-1.54-.52-1.33-1.28-1.69-1.28-1.69-1.05-.72.08-.7.08-.7 1.16.08 1.77 1.19 1.77 1.19 1.03 1.77 2.7 1.26 3.36.96.1-.75.4-1.26.73-1.55-2.55-.29-5.24-1.28-5.24-5.69 0-1.26.45-2.29 1.19-3.1-.12-.29-.52-1.46.11-3.05 0 0 .97-.31 3.18 1.18a11.05 11.05 0 0 1 5.78 0c2.21-1.49 3.18-1.18 3.18-1.18.63 1.59.23 2.76.11 3.05.74.81 1.19 1.84 1.19 3.1 0 4.42-2.69 5.39-5.25 5.68.41.36.78 1.06.78 2.13 0 1.54-.01 2.78-.01 3.16 0 .31.21.68.8.56C20.71 21.39 24 17.08 24 12 24 5.73 18.77.5 12 .5Z" />
      </svg>
    </a>
  );
}
