// Branding is presentation-only. Serialized tags and hash domains stay unchanged.
export const protocolText = value => String(value).replace(/\bASH1\b/g, '0x41534831').replace(/\bASH\b/g, '$ZIRON');

export const fieldCopy = {
  asset_id: 'The first 8 bytes of the tagged genesis-transaction hash. Identifies the asset without repeating its mint.',
  burn_ref: 'The first 16 bytes of the tagged Solana-signature hash. Identifies one burn without repeating its full signature.',
  plan_hash: 'Commits to the predecessor nullifier and the complete beneficiary-and-amount plan. A split must publish one commitment, preventing conflicting divisions being shown to different recipients.',
};
