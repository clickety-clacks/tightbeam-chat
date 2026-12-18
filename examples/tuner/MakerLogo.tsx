import anthropic from './maker-anthropic.svg?raw';
import earendil from './maker-earendil.svg?raw';
import google from './maker-google.svg?raw';
import openai from './maker-openai.svg?raw';

/** The company that makes the harness an agent runs on now, not its model's maker. */
export function harnessMaker(harness: string | null | undefined): { readonly name: string; readonly svg: string } | undefined {
  switch (harness?.trim().toLowerCase()) {
    case 'claude': return { name: 'Anthropic', svg: anthropic };
    case 'codex': return { name: 'OpenAI', svg: openai };
    case 'antigravity': return { name: 'Google', svg: google };
    case 'pi': return { name: 'Earendil', svg: earendil };
    default: return undefined;
  }
}

/** The maker's logo, drawn in the text colour beside it. */
export function MakerLogo({ harness, className }: { readonly harness: string | null | undefined; readonly className?: string }) {
  const maker = harnessMaker(harness);
  if (!maker) return null;
  const svg = maker.svg.replace('<svg ', '<svg fill="currentColor" aria-hidden="true" focusable="false" ');
  return <span className={`tuner-maker ${className ?? ''}`} role="img" aria-label={maker.name} title={maker.name}
    dangerouslySetInnerHTML={{ __html: svg }} />;
}
