'use strict';

function protection(q, name, allowPublicationHash) {
  const quote = field => q.queryGenerator.quoteIdentifier(field);
  const changed = [
    ...['companyId', 'scopeKey', 'ruleSetId', 'version', 'jurisdiction', 'effectiveFrom',
      'effectiveTo', 'sourceReference', 'evidenceReference'].map(field =>
      `NOT (OLD.${quote(field)} <=> NEW.${quote(field)})`),
    'NOT (CAST(OLD.rules AS CHAR) <=> CAST(NEW.rules AS CHAR))',
    'NOT (CAST(OLD.governance AS CHAR) <=> CAST(NEW.governance AS CHAR))',
    allowPublicationHash
      ? `(NOT (OLD.integrityHash <=> NEW.integrityHash) AND NOT
          (OLD.status = 'APPROVED' AND NEW.status = 'PUBLISHED' AND OLD.integrityHash IS NULL
           AND NEW.integrityHash IS NOT NULL AND NEW.integrityHash REGEXP '^[a-f0-9]{64}$'))`
      : 'NOT (OLD.integrityHash <=> NEW.integrityHash)',
  ];
  return q.sequelize.query(`CREATE TRIGGER IF NOT EXISTS ${quote(name)} BEFORE UPDATE ON legal_rule_sets
    FOR EACH ROW BEGIN
      IF NEW.status NOT IN ('DRAFT','IN_REVIEW','APPROVED','PUBLISHED','RETIRED','REJECTED') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Unknown legal rule set status';
      ELSEIF OLD.status IN ('RETIRED','REJECTED') THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Retired or rejected legal rule sets are immutable';
      ELSEIF (OLD.status='DRAFT' AND NEW.status NOT IN ('DRAFT','IN_REVIEW'))
        OR (OLD.status='IN_REVIEW' AND NEW.status NOT IN ('IN_REVIEW','APPROVED','REJECTED'))
        OR (OLD.status='APPROVED' AND NEW.status NOT IN ('APPROVED','PUBLISHED'))
        OR (OLD.status='PUBLISHED' AND NEW.status NOT IN ('PUBLISHED','RETIRED')) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Invalid legal rule set state transition';
      ELSEIF OLD.status<>'DRAFT' AND (${changed.join(' OR ')}) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT='Reviewed legal rule set contents are immutable';
      END IF;
    END`);
}

module.exports = {
  async up(q) {
    if (q.sequelize.getDialect() !== 'mysql') return;
    await protection(q, 'mysql_legal_rule_sets_review_update', true);
    await q.sequelize.query('DROP TRIGGER IF EXISTS mysql_legal_rule_sets_update');
  },
  async down(q) {
    if (q.sequelize.getDialect() !== 'mysql') return;
    await protection(q, 'mysql_legal_rule_sets_update', false);
    await q.sequelize.query('DROP TRIGGER IF EXISTS mysql_legal_rule_sets_review_update');
  },
};
