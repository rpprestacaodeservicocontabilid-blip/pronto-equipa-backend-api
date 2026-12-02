export interface PayrollLoanMovement {
  kind: 'INSTALLMENT' | 'AD_HOC';
  id: string;
  loanId: string;
  amount: string;
}

export function loanMovementReference(item: PayrollLoanMovement) {
  return `${item.kind === 'INSTALLMENT' ? 'loan-installment' : 'loan-repayment'}:${item.id}`;
}

export function isAutomaticLoanReference(reference: string) {
  return reference.startsWith('loan-installment:') || reference.startsWith('loan-repayment:');
}
