import { t, type MessageKey } from '../../shared/i18n';
import type { VizKind } from './match';

/** What a suggestion of `kind` opens, in the interface language. */
export const kindLabel = (kind: VizKind) => t(`smartviz.kind.${kind}` as MessageKey);
