from django.urls import path

from . import views

urlpatterns = [
    path("api/submit-ballot", views.submit_ballot, name="submit_ballot"),
    path("api/check-ballot", views.check_ballot, name="check_ballot"),
    path("api/submit-survey", views.submit_survey, name="submit_survey"),
    path("api/check-survey", views.check_survey, name="check_survey"),
    path("generate-code", views.generate_code, name="generate_code"),
    path("verify-code", views.verify_code, name="verify_code"),
    path("verify-code-test", views.verify_code_test, name="verify_code_test"),  # Only available when DEBUG=True
    path("unverify", views.unverify, name="unverify"),
    path("auth/strivacity-session", views.strivacity_session, name="strivacity_session"),

    # Any paths not matched by some other explicit patter will fall back to the
    # following rules:
    path("", views.index),
    path("<path:frontend_path>", views.index),
]
