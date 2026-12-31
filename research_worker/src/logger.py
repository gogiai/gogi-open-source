import logging


class DatabaseLogHandler(logging.Handler):
    def emit(self, record):
        try:
            from src.database import db
            db._schedule(db.add_log(record.levelname.lower(), self.format(record)))
        except Exception:
            pass


def setup_logger():
    logging.basicConfig(
        level=logging.INFO,
        format='%(asctime)s | %(levelname)s | %(message)s',
        handlers=[logging.StreamHandler()],
    )
    log = logging.getLogger("research_worker")
    log.addHandler(DatabaseLogHandler())
    return log


logger = setup_logger()