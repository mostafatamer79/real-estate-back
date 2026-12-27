import { FinancialController } from './financial.controller';

describe('Direct payment policy', () => {
  const withdrawal = jest.fn();
  const payment = jest.fn();
  const controller = new FinancialController({ requestWithdrawal: withdrawal, payInvoice: payment } as never);
  it('rejects withdrawal without changing the ledger', async () => {
    await expect(controller.requestWithdrawal()).rejects.toThrow('Direct payment');
    expect(withdrawal).not.toHaveBeenCalled();
  });
  it('rejects balance-funded payments without changing an invoice', async () => {
    await expect(controller.payInvoice()).rejects.toThrow('payment gateway');
    expect(payment).not.toHaveBeenCalled();
  });
});
