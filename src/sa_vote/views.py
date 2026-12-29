from collections.abc import Callable
from hashlib import sha256
import json
import logging
import os
import pathlib
import uuid

from django.conf import settings
from django.core.cache import cache
from django.core.exceptions import ImproperlyConfigured
from django.http import Http404, HttpRequest, HttpResponse, JsonResponse
from django.shortcuts import render
from django.templatetags.static import static
from django.template.loader import render_to_string
from django.utils.translation import get_language, gettext as _
from django.views.decorators.csrf import ensure_csrf_cookie
from django.views.decorators.http import require_POST

from sa_util.api import ShareaboutsApi
from sa_util.config import get_shareabouts_config
from pbboston.geodata import load_neighborhoods, load_city
from sa_vote.ballots import Ballot
from sa_vote.decorators import rate_limit_ip, require_voter_session_info
from sa_web.views import HttpRequestWithConfig, apply_language, calc_adding_support, get_shareabouts_user_token, process_shareabouts_config, show_prelaunch_until_go_live_date

VOTER_CODE_TTL_SECONDS = 30 * 60  # 30 minutes
ADMIN_CODE_TTL_SECONDS = 7 * 24 * 60 * 60  # 7 days


logger = logging.getLogger(__name__)


def generate_voter_code() -> str:
    """Generate a random 6-character hexadecimal code."""
    return os.urandom(3).hex()


def hash_pii_voter_id(pii_value: str) -> str:
    """
    Hash a PII-bearing identifier (e.g., phone number or email address) using
    SHA-256 and return the hexadecimal digest for use as a `voter_id`.

    Any `voter_id` derived from personally identifiable information MUST be
    one-way hashed before being cached, stored in the session, or persisted
    upstream. Opaque non-PII identifiers (such as Strivacity `sub` UUIDs or
    randomly generated UUIDs) should be used directly as `voter_id` without
    hashing.
    """
    return sha256(pii_value.encode('utf-8')).hexdigest()


def map_voter_code_to_id(voter_id: str, ttl: int) -> str:
    """
    Cache the voter code mapped to `voter_id` with a specified TTL (time-to-live).
    Returns the generated code.

    If `voter_id` would otherwise contain PII (e.g., a phone number or email
    address), callers MUST hash it first with `hash_pii_voter_id()`.
    """
    code = generate_voter_code()
    cache.set(f'voter_code:{code}', voter_id, ttl)
    return code


def get_mapped_voter_id(code: str) -> str | None:
    """
    Retrieve the cached `voter_id` for the given voter code.
    Returns the `voter_id` if found, otherwise None.
    """
    return cache.get(f'voter_code:{code}')


def send_verification_sms(phone_number: str, code: str) -> None:
    """
    Send an SMS containing the verification code to the phone number using Twilio.
    """
    account_sid = getattr(settings, 'TWILIO_ACCOUNT_SID', None)
    api_key = getattr(settings, 'TWILIO_API_KEY', None)
    api_secret = getattr(settings, 'TWILIO_API_SECRET', None)
    from_number = getattr(settings, 'TWILIO_PHONE_NUMBER', None)

    if not account_sid or not api_key or not api_secret or not from_number:
        raise ImproperlyConfigured('Twilio settings (TWILIO_ACCOUNT_SID, TWILIO_API_KEY, TWILIO_API_SECRET, TWILIO_PHONE_NUMBER) must be configured.')

    from twilio.rest import Client
    client = Client(api_key, api_secret, account_sid=account_sid)
    code = code.upper()
    message_body = render_to_string('sa_vote/sms_verification_message.txt', {'code': code}).strip()
    client.messages.create(
        body=message_body,
        from_=from_number,
        to=phone_number,
    )
    logging.info(f'Sent message to {phone_number}: {message_body!r}')


def normalize_phone_number(country_code: str, phone_number: str) -> str:
    """
    Normalize a phone number to a standard E.164 format for comparison.
    """
    cc_digits = ''.join(filter(str.isdigit, country_code))
    pn_digits = ''.join(filter(str.isdigit, phone_number))
    return f'+{cc_digits}{pn_digits}'


def parse_phone_number(request: HttpRequest) -> tuple[str, str]:
    """
    Parse the phone number and country code from the request.
    Returns a tuple of (country_code, phone_number).
    """
    phone_number = None
    country_code = '1'

    if request.body:
        try:
            body = json.loads(request.body.decode('utf-8'))
            if isinstance(body, dict):
                phone_number = str(body.get('phone_number'))
                if 'country_code' in body:
                    country_code = str(body.get('country_code'))
        except (ValueError, UnicodeDecodeError):
            pass

    if not phone_number and request.POST:
        phone_number = str(request.POST.get('phone_number'))
        if 'country_code' in request.POST:
            country_code = str(request.POST.get('country_code'))

    if not phone_number or not any(char.isdigit() for char in str(phone_number)):
        raise ValueError('Missing or invalid "phone_number" parameter')

    return country_code, phone_number


def parse_voter_code(request: HttpRequest) -> str:
    """
    Parse the voter code from the request.
    Returns a normalized voter code.
    """
    code = None
    if request.body:
        try:
            body = json.loads(request.body.decode('utf-8'))
            if isinstance(body, dict):
                code = body.get('code')
        except (ValueError, UnicodeDecodeError):
            pass

    if not code and request.POST:
        code = request.POST.get('code')

    code = str(code).strip().lower() if code else None

    if not code:
        raise ValueError('Missing "code" parameter')

    return code


@rate_limit_ip(count=2, period=60, key_prefix='generate_code_2perminute')
@rate_limit_ip(count=5, period=3600, key_prefix='generate_code_5perhour')
@process_shareabouts_config
def generate_code(request: HttpRequestWithConfig) -> HttpResponse:
    """
    A view to generate a verification code for a voter.
    - Accepts POST with JSON or form-encoded `phone_number` (and optional `country_code`).
    - Normalizes and hashes the phone number.
    - Queries the upstream Shareabouts API to ensure the voter has not already voted.
    - Generates a 6-character hex code and stores it in cache with a 30-minute TTL.
    - Sends an SMS with the code via Twilio.
    - Returns 201 Created on success, 400 if already voted or missing phone number,
      502 on upstream/Twilio failure.
    """
    if not getattr(settings, 'ENABLE_SMS_VOTER_CODES', False):
        return JsonResponse({'error': 'SMS voter codes are disabled'}, status=404)

    if request.method != 'POST':
        return HttpResponse(status=405)

    try:
        country_code, phone_number = parse_phone_number(request)
    except ValueError as exc:
        return JsonResponse({'error': str(exc)}, status=400)

    normalized_phone = normalize_phone_number(country_code, str(phone_number))
    # Phone numbers are PII, so hash them before using them as a voter_id.
    voter_id = hash_pii_voter_id(normalized_phone)

    ballotbox_key = settings.SHAREABOUTS.get('BALLOTBOX_KEY')
    if not ballotbox_key:
        raise ImproperlyConfigured('Missing BALLOTBOX_KEY in SHAREABOUTS settings')

    config = request.shareabouts_config
    api = ShareaboutsApi(config, request, api_key=ballotbox_key)
    try:
        existing = api.get('ballots', voter_id=voter_id)
    except:
        logger.exception('Failed to query API server')
        return JsonResponse({
            'error': 'Failed to query API server',
            'label': _('Failed to query API server'),
        }, status=502)

    if existing is None:
        logger.error('Failed to find ballots submission set on API server')
        return JsonResponse({
            'error': 'Failed to find ballots on API server',
            'label': _('Failed to find ballots on API server'),
        }, status=502)

    if len(existing['results']) > 0:
        return JsonResponse({
            'error': 'A ballot has already been submitted for this phone number',
            'phone_number': normalized_phone,
        }, status=403)

    code = map_voter_code_to_id(voter_id, VOTER_CODE_TTL_SECONDS)

    try:
        send_verification_sms(normalized_phone, code)
    except:
        logger.exception('Failed to send verification SMS')
        return JsonResponse({
            'error': 'Failed to send verification SMS',
            'label': _('Failed to send verification SMS to %(phone_number)s') % {'phone_number': normalized_phone},
        }, status=502)

    return JsonResponse({'status': 'success', 'message': 'Verification code sent'}, status=201)

def admin_generate_code(request: HttpRequestWithConfig, *args, **kwargs) -> HttpResponse:
    """
    Compatibility wrapper delegating to sa_admin.views.admin_generate_code.
    """
    from sa_admin.views import admin_generate_code as _admin_generate_code
    return _admin_generate_code(request, *args, **kwargs)


@rate_limit_ip(count=10, period=60, key_prefix='verify_code')
@process_shareabouts_config
def verify_code(request: HttpRequestWithConfig) -> HttpResponse:
    """
    A view to verify a voter code. Accepts code via POST. If code is valid
    should set voter_id and voter_verified in the session and return a
    204 response. If code is invalid should return a 404.
    """
    if request.method != 'POST':
        return HttpResponse(status=405)

    try:
        code = parse_voter_code(request)
    except ValueError as exc:
        return JsonResponse({'error': str(exc)}, status=400)

    # If a skeleton code is provided, it can be used indefinitely.
    if code == request.shareabouts_config.get('app', {}).get('skeleton_code'):
        # Random UUIDs contain no PII, so use directly as voter_id without hashing.
        voter_id = str(uuid.uuid4())
    else:
        voter_id = get_mapped_voter_id(code)

    if not voter_id:
        return JsonResponse({'error': 'Invalid or expired code'}, status=404)

    request.session['voter_id'] = voter_id
    request.session['voter_verified'] = True
    request.session['voter_auth_method'] = 'manual_code'
    return JsonResponse({'voter_id': voter_id}, status=200)


def verify_code_test(request: HttpRequest) -> HttpResponse:
    """
    A test view to verify a voter code.
    - Should only be available when `DEBUG=True`.
    - Should accept a `code` query string parameter via GET for simplicity.
    - Should use hard-coded codes for testing:
        - `123456` is a valid code for a user and will get written to the session and return a 204 response
        - Anything else will result in a 404 invalid code
    """
    if not settings.DEBUG:
        raise Http404

    code = request.GET.get('code')

    if code is None:
        return JsonResponse({'error': 'Missing "code" parameter'}, status=400)
    elif code == '123456':
        fake_phone = normalize_phone_number('1', '555-123-4567')
        # Hash phone number since it is PII.
        request.session['voter_id'] = hash_pii_voter_id(fake_phone)
        request.session['voter_verified'] = True
        return HttpResponse(status=204)
    else:
        return JsonResponse({'error': 'Invalid code'}, status=404)


def unverify(request: HttpRequest) -> HttpResponse:
    """
    A view to unverify a voter.
    - Removes voter_id, voter_verified, and voter_auth_method from the Django session
      without logging out the browser's external Boston Home / Strivacity session.
    """
    request.session.pop('voter_id', None)
    request.session.pop('voter_verified', None)
    request.session.pop('voter_auth_method', None)
    return HttpResponse(status=204)


def get_strivacity_jwks_uri(issuer: str) -> str:
    """Resolve and cache the JWKS URI from Strivacity's OIDC discovery document."""
    cache_key = f'strivacity_jwks_uri:{issuer}'
    jwks_uri = cache.get(cache_key)
    if jwks_uri:
        return jwks_uri

    import requests
    discovery_url = f"{issuer.rstrip('/')}/.well-known/openid-configuration"
    resp = requests.get(discovery_url, timeout=10)
    resp.raise_for_status()
    jwks_uri = resp.json()['jwks_uri']
    cache.set(cache_key, jwks_uri, 3600)
    return jwks_uri


def verify_strivacity_id_token(id_token: str, issuer: str, client_id: str) -> dict:
    """Verify a Strivacity RS256 OIDC ID token against the issuer's JWKS."""
    import jwt
    from jwt import PyJWKClient

    jwks_uri = get_strivacity_jwks_uri(issuer)
    jwk_client = PyJWKClient(jwks_uri)
    signing_key = jwk_client.get_signing_key_from_jwt(id_token)
    base_issuer = issuer.rstrip('/')
    return jwt.decode(
        id_token,
        signing_key.key,
        algorithms=['RS256'],
        audience=client_id,
        issuer=[base_issuer, f'{base_issuer}/'],
        options={'require': ['exp', 'iss', 'aud', 'sub']},
    )


@ensure_csrf_cookie
@require_POST
@process_shareabouts_config
def strivacity_session(request: HttpRequestWithConfig) -> HttpResponse:
    """
    Verify a Strivacity OIDC ID token and bridge it into the Django voter session.
    Returns 200 with verified claims and ballot/survey status, or 403 if invalid.
    """
    issuer = getattr(settings, 'STRIVACITY_ISSUER', None)
    client_id = getattr(settings, 'STRIVACITY_CLIENT_ID', None)
    if not issuer or not client_id:
        return JsonResponse({'error': 'Strivacity is not configured'}, status=500)

    try:
        body = json.loads(request.body.decode('utf-8')) if request.body else {}
    except (ValueError, UnicodeDecodeError):
        return JsonResponse({'error': 'Invalid JSON body'}, status=403)

    id_token = body.get('id_token') if isinstance(body, dict) else None
    if not id_token or not isinstance(id_token, str):
        return JsonResponse({'error': 'Missing or invalid id_token'}, status=403)

    try:
        claims = verify_strivacity_id_token(id_token, issuer=issuer, client_id=client_id)
    except Exception as exc:
        logger.warning('Strivacity ID token verification failed: %s', exc)
        return JsonResponse({'error': 'Invalid or expired ID token'}, status=403)

    # Strivacity's `sub` is an opaque non-PII UUID, so use it directly as voter_id.
    voter_id = claims['sub']
    request.session['voter_id'] = voter_id
    request.session['voter_verified'] = True
    request.session['voter_auth_method'] = 'strivacity'

    has_voted = None
    has_survey = None
    ballotbox_key = settings.SHAREABOUTS.get('BALLOTBOX_KEY')
    if ballotbox_key:
        api = ShareaboutsApi(request.shareabouts_config, request, api_key=ballotbox_key)
        try:
            ballots = api.get('ballots', voter_id=voter_id)
            has_voted = bool(ballots and len(ballots.get('results', [])) > 0)
        except Exception as exc:
            logger.warning('Failed to check ballot status for Strivacity session: %s', exc)

        try:
            surveys = api.get('surveys', voter_id=voter_id)
            has_survey = bool(surveys and len(surveys.get('results', [])) > 0)
        except Exception as exc:
            logger.warning('Failed to check survey status for Strivacity session: %s', exc)

    return JsonResponse({
        'status': 'ok',
        'voter_id': voter_id,
        'claims': claims,
        'has_voted': has_voted,
        'has_survey': has_survey,
    }, status=200)


@ensure_csrf_cookie
@require_POST
@require_voter_session_info
@apply_language
@process_shareabouts_config
def submit_ballot(request: HttpRequestWithConfig) -> HttpResponse:
    """
    Submit a voter's ballot choices.
    Requires an active verified session (voter_verified=True, voter_id present).
    Validates proposals (1-5 valid slugs), checks for upstream duplicates, and
    posts anonymous ballot data to the ballot box place.
    """
    try:
        body = json.loads(request.body.decode('utf-8'))
    except (ValueError, UnicodeDecodeError):
        return JsonResponse({'error': 'Invalid JSON body'}, status=400)

    if not isinstance(body, dict):
        return JsonResponse({'error': 'Invalid request body; expected JSON object'}, status=400)

    proposals = body.get('proposals')
    if not isinstance(proposals, list) or len(proposals) < 1 or len(proposals) > 5:
        return JsonResponse({'error': f'Invalid proposals count: {proposals!r}', 'label': _('Must select between 1 and 5 proposals')}, status=400)

    if len(set(proposals)) != len(proposals):
        return JsonResponse({'error': 'Duplicate proposals', 'label': _('Proposals must not contain duplicate selections')}, status=400)

    ballot = Ballot.from_config(request.shareabouts_config, lang=get_language() or 'en')
    valid_slugs = ballot.slugs
    for slug in proposals:
        if not isinstance(slug, str) or slug not in valid_slugs:
            return JsonResponse({'error': f'Proposal not found: {slug!r}', 'label': _('Proposal not found: %(slug)s') % {'slug': slug}}, status=400)

    ballotbox_id = settings.SHAREABOUTS.get('BALLOTBOX_ID')
    ballotbox_key = settings.SHAREABOUTS.get('BALLOTBOX_KEY')

    if not ballotbox_id or not ballotbox_key:
        return JsonResponse({'error': 'Ballot submission is not configured properly'}, status=500)

    voter_id = request.session['voter_id']
    api = ShareaboutsApi(request.shareabouts_config, request, api_key=ballotbox_key)

    try:
        ballots = api.get('ballots', voter_id=voter_id)
    except Exception as exc:
        return JsonResponse({'error': f'Failed to query API server: {exc}'}, status=502)

    try:
        ballot_count = len(ballots.get('results', [])) if ballots else 0
    except Exception as exc:
        logger.exception('Failed to process existing ballots')
        return JsonResponse({'error': f'Failed to process existing ballots: {exc}'}, status=500)

    if ballot_count > 0:
        return JsonResponse({'error': 'A ballot has already been submitted for this voter', 'label': _('It appears that you have already submitted a ballot.')}, status=409)

    lang = get_language() or 'en'
    payload = {
        'voter_id': voter_id,
        'lang': lang,
        'anonymous_proposals': proposals,
    }

    try:
        api.create(f'places/{ballotbox_id}/ballots', json=payload)
    except Exception as exc:
        return JsonResponse({'error': 'Failed to submit ballot to upstream server', 'details': str(exc)}, status=502)

    return JsonResponse({'status': 'success', 'message': 'Ballot submitted successfully'}, status=201)


@ensure_csrf_cookie
@require_voter_session_info
@apply_language
@process_shareabouts_config
def check_ballot(request: HttpRequestWithConfig) -> HttpResponse:
    """
    Retrieve whether there is an existing ballot for the current voter.
    Requires an active verified session (voter_verified=True, voter_id present).
    """
    voter_id = request.session['voter_id']
    ballotbox_key = settings.SHAREABOUTS.get('BALLOTBOX_KEY')
    api = ShareaboutsApi(request.shareabouts_config, request, api_key=ballotbox_key)

    try:
        ballots = api.get('ballots', voter_id=voter_id)
    except Exception as exc:
        return JsonResponse({'error': f'Failed to query API server: {exc}'}, status=502)

    try:
        exists = ballots and len(ballots.get('results', [])) > 0
    except Exception as exc:
        logger.exception('Failed to process existing ballots')
        return JsonResponse({'error': f'Failed to process existing ballots: {exc}'}, status=500)

    return JsonResponse({'exists': exists}, status=200)

@ensure_csrf_cookie
@require_POST
@require_voter_session_info
@apply_language
@process_shareabouts_config
def submit_survey(request: HttpRequestWithConfig) -> HttpResponse:
    """
    Submit a voter's demographic survey answers.
    Requires an active verified session (voter_verified=True, voter_id present).
    Transforms incoming keys to anonymous_<key>, checks for upstream duplicates,
    posts anonymous survey data to the ballot box place, and invalidates session.
    """
    try:
        body = json.loads(request.body.decode('utf-8'))
    except (ValueError, UnicodeDecodeError):
        return JsonResponse({'error': 'Invalid JSON body'}, status=400)

    if not isinstance(body, dict):
        return JsonResponse({'error': 'Invalid survey data; expected JSON object'}, status=400)

    ballotbox_id = settings.SHAREABOUTS.get('BALLOTBOX_ID')
    ballotbox_key = settings.SHAREABOUTS.get('BALLOTBOX_KEY')

    if not ballotbox_id or not ballotbox_key:
        return JsonResponse({'error': 'Survey submission is not configured properly'}, status=500)

    voter_id = request.session['voter_id']
    api = ShareaboutsApi(request.shareabouts_config, request, api_key=ballotbox_key)

    try:
        surveys = api.get('surveys', voter_id=voter_id)
    except Exception as exc:
        return JsonResponse({'error': f'Failed to query API server: {exc}'}, status=502)

    if surveys and len(surveys.get('results', [])) > 0:
        return JsonResponse({'error': 'A survey has already been submitted for this voter'}, status=409)

    lang = get_language() or 'en'
    payload = {
        **body,
        'voter_id': voter_id,
        'lang': lang,
    }

    try:
        api.create(f'places/{ballotbox_id}/surveys', json=payload)
    except Exception as exc:
        return JsonResponse({'error': 'Failed to submit survey to upstream server', 'details': str(exc)}, status=502)

    # Invalidate voter session without touching external IdP session
    request.session.pop('voter_id', None)
    request.session.pop('voter_verified', None)
    request.session.pop('voter_auth_method', None)
    return JsonResponse({'status': 'success', 'message': 'Survey submitted successfully'}, status=201)


@ensure_csrf_cookie
@require_voter_session_info
@apply_language
@process_shareabouts_config
def check_survey(request: HttpRequestWithConfig) -> HttpResponse:
    voter_id = request.session['voter_id']
    api = ShareaboutsApi(request.shareabouts_config, request, api_key=settings.SHAREABOUTS.get('BALLOTBOX_KEY'))

    try:
        surveys = api.get('surveys', voter_id=voter_id)
    except Exception as exc:
        return JsonResponse({'error': f'Failed to query API server: {exc}'}, status=502)

    try:
        exists = surveys and len(surveys.get('results', [])) > 0
    except Exception as exc:
        logger.exception('Failed to process existing surveys')
        return JsonResponse({'error': f'Failed to process existing surveys: {exc}'}, status=500)

    return JsonResponse({'exists': exists})


@ensure_csrf_cookie
@apply_language
@process_shareabouts_config
@show_prelaunch_until_go_live_date
def index(request, frontend_path=None):
    api = ShareaboutsApi(request.shareabouts_config, request)

    # Get the content of the static pages linked in the menu.
    pages_config = request.shareabouts_config.get('pages', [])
    pages_config_json = json.dumps(pages_config)

    # Instead of loading the place (idea) configuration, load
    # the voting configuration and ballot proposals.
    ballot_config = request.shareabouts_config.get('ballot', {})
    assert isinstance(ballot_config, dict), 'Ballot configuration must be a dictionary.'

    ballot_config['adding_supported'] = calc_adding_support(ballot_config.get('adding_supported'))

    # Load the ballot proposals.
    ballot = Ballot.from_config(request.shareabouts_config, lang=get_language())
    ballot_json = ballot.to_json()

    user_token_json = json.dumps(get_shareabouts_user_token(request))

    neighborhoods = load_neighborhoods()
    path_prefix = settings.BASE_URL

    # Each language's share link opens the page in that language.
    share_url = 'https://participate.boston.gov/vote/'
    share_images = [
        {
            **image,
            'path': static(image['file']),
            'url': f'{share_url}?language={image["code"]}',
        }
        for image in request.shareabouts_config.get('app', {}).get('share', {}).get('images', [])
    ]
    share_image = next(
        (image for image in share_images if image['code'] == get_language()),
        share_images[0] if share_images else None,
    )
    for image in share_images:
        image['selected'] = image is share_image

    context = {'config': request.shareabouts_config,

               'ballot_config': ballot_config,

               'route_prefix': path_prefix + '/vote',
               'api_prefix': path_prefix + '/api',

               'user_token_json': user_token_json,
               'pages_config': pages_config,
               'pages_config_json': pages_config_json,

               'API_ROOT': api.root,
               'DATASET_ROOT': api.dataset_root,

               'api_user': api.current_user(default=None),

               # Geo-data for Boston
               'neighborhoods': neighborhoods,

               # Ballot proposal data
               'ballot_json': ballot_json,

               # Promo images for sharing
               'share_images': share_images,
               'share_image': share_image,

               # Site root useful for automatic translation
               'site_root': settings.SITE_ROOT,

               # Boston Home (Strivacity) OIDC config for Native Journey auth
               'strivacity_config': {
                   'issuer': getattr(settings, 'STRIVACITY_ISSUER', None),
                   'clientId': getattr(settings, 'STRIVACITY_CLIENT_ID', None),
               },
               }

    return api.respond_with_session_cookie(render(request, 'sa_vote/index.html', context))
