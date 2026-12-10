-- A saved walkthrough previously marked the lead done without closing it.
UPDATE `orchestrators`
SET `state` = 'active', `version` = `version` + 1
WHERE `state` = 'done';
