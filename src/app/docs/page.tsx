import { permanentRedirect } from 'next/navigation';

const DOCS_URL = 'https://docs.sunshade.icu/docs/apps/sunshade-tracker';

export default function DocsPage() {
  permanentRedirect(DOCS_URL);
}
