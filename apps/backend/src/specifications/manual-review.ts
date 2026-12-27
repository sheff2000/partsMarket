import { hasOriginalProof, type assessSpecifications } from './assessment.js';

type Assessment=ReturnType<typeof assessSpecifications>;
type Item=Assessment['items'][number];

/** A manager can explicitly approve literal text and identification in a batch.
 * Every selected value must retain its own exact evidence and untouched draft. */
export function canApproveTogether(item:Item,assessment?:Pick<Assessment,'status'>) {
  const current=item.current;
  return (!assessment || assessment.status==='open') && item.outcome==='review' && !!item.parameter_id &&
    !!current && current.state==='known' && current.revision==='1' && !current.reviewed && !current.stale &&
    item.reasons.length>0 && item.reasons.every(reason=>reason==='free_text' || reason==='identification') &&
    hasOriginalProof(item);
}
