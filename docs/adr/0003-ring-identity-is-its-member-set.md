# A Ring is identified by its exact member set

A Ring's identity, and so its single Referral, is the sorted set of member Claims at detection time. This keeps "one Referral per Ring" a plain uniqueness rule with no extra state. The known cost: if a new Claim later joins the network, its Ring has a different member set and gets a second Referral while the first remains; a stable network identity that survives growth would be the fix.
