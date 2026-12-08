"""Report failed operations without exposing subprocess output or credentials."""

import subprocess


class OperationError(Exception):
    pass


class ValidationError(ValueError):
    """An explicitly constructed validation message safe to show operators."""


def run_checked(stage, command, **kwargs):
    try:
        return subprocess.run(command, check=True, **kwargs)
    except subprocess.CalledProcessError as error:
        raise OperationError(f"{stage} failed (exit {error.returncode})") from None
    except OSError as error:
        raise OperationError(f"{stage} could not start ({type(error).__name__})") from None
