"""What the dashboard says of today follows the calendar day, even when no trade lands after midnight: the figures and the
dashboard cache read one date, the market's (capital.market_today)."""
from service.account import capital
from service.account.paper_wallet_service import PaperWalletService


def test_dashboard_today_rolls_over_without_new_trades(tmp_path, monkeypatch):
    class Clock:
        value = '2026-09-08'
    monkeypatch.setattr(capital, 'market_today', lambda _market, _now=None: Clock.value)
    ledger = PaperWalletService(db_path=tmp_path/'paper.db', config_path=tmp_path/'config.json', security_master_path=tmp_path/'master.csv')
    try:
        base = {'trade_date':'2026-09-08','market':'台股','code':'2330'}
        ledger.local_save_trade({**base,'trade_id':'B1','action':'買進','trade_info':'1000@100','trade_time':'09:00'})
        ledger.local_save_trade({**base,'trade_id':'S1','action':'賣出','trade_info':'1000@110','trade_time':'10:00'})
        before = ledger.get_dashboard()['capital']['台股']['used_today']
        assert before == 100_000 and ledger.get_overview('台股')['realized']['today'] == 9751
        Clock.value = '2026-09-09'
        direct = ledger.get_capital()['台股']['used_today']
        cached = ledger.get_dashboard()['capital']['台股']['used_today']
        assert direct == 0 and ledger.get_overview('台股')['realized']['today'] == 0
        assert cached == direct, {'yesterday':before,'fresh_today':direct,'dashboard_today':cached}
    finally:
        ledger.shutdown()
