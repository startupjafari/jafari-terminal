-- Phase 3: CA keys in an HSM (TD-005). Additive only.
--
-- `cas.signer` already names the backend (`file` = sealed with the server
-- secret in `sealed_key`; now also `pkcs11`). For an HSM-held key the row
-- records where the key is: JSON {"v":1,"token":…,"label":…,"id":<hex CKA_ID>,
-- "alg":"ed25519"|"ecdsa-p256"|"ecdsa-p384"}. `sealed_key` stays empty for
-- such rows. NULL for sealed keys.
ALTER TABLE cas ADD COLUMN signer_ref TEXT;
