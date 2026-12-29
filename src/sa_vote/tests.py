import json
import os
from hashlib import sha256
from unittest.mock import MagicMock, patch

from django.conf import settings
from django.core.cache import cache
from django.http import Http404, HttpResponse
from django.test import Client, override_settings, RequestFactory, SimpleTestCase


class NormalizePhoneNumberTests(SimpleTestCase):
    """Unit tests for the normalize_phone_number utility."""

    def test_strips_non_digits_from_phone_number(self):
        from sa_vote.views import normalize_phone_number
        result = normalize_phone_number('1', '555-123-4567')
        self.assertEqual(result, '+15551234567')

    def test_strips_plus_from_country_code(self):
        from sa_vote.views import normalize_phone_number
        result = normalize_phone_number('+1', '555-123-4567')
        self.assertEqual(result, '+15551234567')

    def test_strips_parens_and_spaces_from_phone_number(self):
        from sa_vote.views import normalize_phone_number
        result = normalize_phone_number('1', '(555) 123 4567')
        self.assertEqual(result, '+15551234567')

    def test_handles_international_country_code(self):
        from sa_vote.views import normalize_phone_number
        result = normalize_phone_number('44', '7911 123456')
        self.assertEqual(result, '+447911123456')

    def test_handles_dots_in_phone_number(self):
        from sa_vote.views import normalize_phone_number
        result = normalize_phone_number('1', '555.123.4567')
        self.assertEqual(result, '+15551234567')


class RateLimitIpDecoratorTests(SimpleTestCase):
    """Unit tests for the rate_limit_ip decorator."""

    def setUp(self):
        cache.clear()

    def test_requests_within_limit_allowed(self):
        from sa_vote.decorators import rate_limit_ip

        @rate_limit_ip(count=2, period=60, key_prefix='test_limit')
        def dummy_view(request):
            return HttpResponse('ok', status=200)

        factory = RequestFactory()
        req1 = factory.post('/', REMOTE_ADDR='1.2.3.4')
        req2 = factory.post('/', REMOTE_ADDR='1.2.3.4')

        res1 = dummy_view(req1)
        res2 = dummy_view(req2)

        self.assertEqual(res1.status_code, 200)
        self.assertEqual(res2.status_code, 200)

    def test_requests_exceeding_limit_blocked_with_429(self):
        from sa_vote.decorators import rate_limit_ip

        @rate_limit_ip(count=2, period=60, key_prefix='test_block')
        def dummy_view(request):
            return HttpResponse('ok', status=200)

        factory = RequestFactory()
        req1 = factory.post('/', REMOTE_ADDR='1.2.3.4')
        req2 = factory.post('/', REMOTE_ADDR='1.2.3.4')
        req3 = factory.post('/', REMOTE_ADDR='1.2.3.4')

        res1 = dummy_view(req1)
        res2 = dummy_view(req2)
        res3 = dummy_view(req3)

        self.assertEqual(res1.status_code, 200)
        self.assertEqual(res2.status_code, 200)
        self.assertEqual(res3.status_code, 429)
        self.assertEqual(res3.headers.get('Retry-After'), '60')
        data = json.loads(res3.content)
        self.assertIn('error', data)

    def test_different_ips_have_independent_limits(self):
        from sa_vote.decorators import rate_limit_ip

        @rate_limit_ip(count=1, period=60, key_prefix='test_ips')
        def dummy_view(request):
            return HttpResponse('ok', status=200)

        factory = RequestFactory()
        req_ip1 = factory.post('/', REMOTE_ADDR='1.2.3.4')
        req_ip2 = factory.post('/', REMOTE_ADDR='5.6.7.8')

        res1 = dummy_view(req_ip1)
        res2 = dummy_view(req_ip2)

        self.assertEqual(res1.status_code, 200)
        self.assertEqual(res2.status_code, 200)

    def test_proxied_ip_from_x_forwarded_for_used(self):
        from sa_vote.decorators import rate_limit_ip

        @rate_limit_ip(count=1, period=60, key_prefix='test_proxy')
        def dummy_view(request):
            return HttpResponse('ok', status=200)

        factory = RequestFactory()
        # REMOTE_ADDR is proxy, HTTP_X_FORWARDED_FOR is client
        req1 = factory.post('/', REMOTE_ADDR='10.0.0.1', HTTP_X_FORWARDED_FOR='203.0.113.195')
        req2 = factory.post('/', REMOTE_ADDR='10.0.0.1', HTTP_X_FORWARDED_FOR='203.0.113.195')
        req3 = factory.post('/', REMOTE_ADDR='10.0.0.1', HTTP_X_FORWARDED_FOR='198.51.100.10')

        self.assertEqual(dummy_view(req1).status_code, 200)
        self.assertEqual(dummy_view(req2).status_code, 429)
        self.assertEqual(dummy_view(req3).status_code, 200)

    def test_retry_after_uses_cache_ttl_when_available(self):
        from sa_vote.decorators import rate_limit_ip

        @rate_limit_ip(count=1, period=60, key_prefix='test_ttl')
        def dummy_view(request):
            return HttpResponse('ok', status=200)

        factory = RequestFactory()
        req1 = factory.post('/', REMOTE_ADDR='1.2.3.4')
        req2 = factory.post('/', REMOTE_ADDR='1.2.3.4')

        dummy_view(req1)

        # Mock ttl method on cache backend
        with patch.object(cache, 'ttl', create=True, return_value=27):
            res = dummy_view(req2)
            self.assertEqual(res.status_code, 429)
            self.assertEqual(res.headers.get('Retry-After'), '27')
            data = json.loads(res.content)
            self.assertIn('27 seconds', data.get('detail', ''))

    def test_retry_after_falls_back_to_period_when_ttl_fails_or_invalid(self):
        from sa_vote.decorators import rate_limit_ip

        @rate_limit_ip(count=1, period=60, key_prefix='test_fallback')
        def dummy_view(request):
            return HttpResponse('ok', status=200)

        factory = RequestFactory()
        req1 = factory.post('/', REMOTE_ADDR='1.2.3.4')
        req2 = factory.post('/', REMOTE_ADDR='1.2.3.4')

        dummy_view(req1)

        # When ttl returns -1 or raises an error, fallback to period
        with patch.object(cache, 'ttl', create=True, return_value=-1):
            res = dummy_view(req2)
            self.assertEqual(res.status_code, 429)
            self.assertEqual(res.headers.get('Retry-After'), '60')


@override_settings(DEBUG=True)
class VerifyCodeTestViewUnitTests(SimpleTestCase):
    """Unit tests for verify_code_test using RequestFactory (no URL routing)."""

    def test_valid_code_returns_204(self):
        from sa_vote.views import verify_code_test
        request = RequestFactory().get('/', {'code': '123456'})
        request.session = {}
        response = verify_code_test(request)
        self.assertEqual(response.status_code, 204)

    def test_valid_code_sets_voter_verified_on_session(self):
        from sa_vote.views import verify_code_test
        request = RequestFactory().get('/', {'code': '123456'})
        request.session = {}
        verify_code_test(request)
        self.assertTrue(request.session.get('voter_verified'))

    def test_valid_code_sets_voter_id_on_session(self):
        from sa_vote.views import verify_code_test, normalize_phone_number
        request = RequestFactory().get('/', {'code': '123456'})
        request.session = {}
        verify_code_test(request)

        expected_id = normalize_phone_number('1', '555-123-4567')
        expected_hash = sha256(expected_id.encode('utf-8')).hexdigest()
        self.assertEqual(request.session.get('voter_id'), expected_hash)

    def test_invalid_code_returns_404(self):
        from sa_vote.views import verify_code_test
        request = RequestFactory().get('/', {'code': '000000'})
        request.session = {}
        response = verify_code_test(request)
        self.assertEqual(response.status_code, 404)
        data = json.loads(response.content)
        self.assertIn('error', data)

    def test_invalid_code_does_not_set_session(self):
        from sa_vote.views import verify_code_test
        request = RequestFactory().get('/', {'code': 'wrong'})
        request.session = {}
        verify_code_test(request)
        self.assertNotIn('voter_id', request.session)
        self.assertNotIn('voter_verified', request.session)

    def test_missing_code_returns_400(self):
        from sa_vote.views import verify_code_test
        request = RequestFactory().get('/')
        request.session = {}
        response = verify_code_test(request)
        self.assertEqual(response.status_code, 400)
        data = json.loads(response.content)
        self.assertIn('error', data)

    @override_settings(DEBUG=False)
    def test_raises_404_when_debug_is_false(self):
        from sa_vote.views import verify_code_test
        request = RequestFactory().get('/', {'code': '123456'})
        request.session = {}
        with self.assertRaises(Http404):
            verify_code_test(request)


class UnverifyViewUnitTests(SimpleTestCase):
    """Unit tests for unverify using RequestFactory (no URL routing)."""

    def test_returns_204(self):
        from sa_vote.views import unverify
        request = RequestFactory().get('/')
        request.session = {}
        response = unverify(request)
        self.assertEqual(response.status_code, 204)

    def test_clears_voter_id_from_session(self):
        from sa_vote.views import unverify
        request = RequestFactory().get('/')
        request.session = {'voter_id': 'abc123', 'voter_verified': True}
        unverify(request)
        self.assertNotIn('voter_id', request.session)

    def test_clears_voter_verified_from_session(self):
        from sa_vote.views import unverify
        request = RequestFactory().get('/')
        request.session = {'voter_id': 'abc123', 'voter_verified': True}
        unverify(request)
        self.assertNotIn('voter_verified', request.session)

    def test_is_safe_on_fresh_session(self):
        from sa_vote.views import unverify
        request = RequestFactory().get('/')
        request.session = {}
        # Should not raise
        response = unverify(request)
        self.assertEqual(response.status_code, 204)


from django.core.cache import cache
from django.contrib.auth.models import AnonymousUser


class VerifyCodeUnitTests(SimpleTestCase):
    """Tests for the verify_code endpoint using RequestFactory."""

    def setUp(self):
        self.factory = RequestFactory()
        cache.clear()

    def test_non_post_returns_405(self):
        from sa_vote.views import verify_code
        request = self.factory.get('/vote/verify-code')
        response = verify_code(request)
        self.assertEqual(response.status_code, 405)

    def test_missing_code_returns_400(self):
        from sa_vote.views import verify_code
        request = self.factory.post(
            '/vote/verify-code',
            data=json.dumps({}),
            content_type='application/json'
        )
        response = verify_code(request)
        self.assertEqual(response.status_code, 400)
        data = json.loads(response.content)
        self.assertIn('error', data)

    def test_invalid_or_expired_code_returns_404(self):
        from sa_vote.views import verify_code
        request = self.factory.post(
            '/vote/verify-code',
            data=json.dumps({'code': 'deadbeef'}),
            content_type='application/json'
        )
        response = verify_code(request)
        self.assertEqual(response.status_code, 404)
        data = json.loads(response.content)
        self.assertIn('error', data)

    def test_valid_code_sets_session_and_returns_200_with_voter_id(self):
        from sa_vote.views import verify_code
        cache.set('voter_code:a1b2c3', 'hashed_voter_id', timeout=1800)

        request = self.factory.post(
            '/vote/verify-code',
            data=json.dumps({'code': 'a1b2c3'}),
            content_type='application/json'
        )
        request.session = {}
        response = verify_code(request)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(json.loads(response.content), {'voter_id': 'hashed_voter_id'})
        self.assertEqual(request.session.get('voter_id'), 'hashed_voter_id')
        self.assertTrue(request.session.get('voter_verified'))
        self.assertEqual(request.session.get('voter_auth_method'), 'manual_code')

    def test_code_is_case_insensitive_and_whitespace_stripped(self):
        from sa_vote.views import verify_code
        cache.set('voter_code:a1b2c3', 'hashed_voter_id', timeout=1800)

        request = self.factory.post(
            '/vote/verify-code',
            data=json.dumps({'code': '  A1B2C3  '}),
            content_type='application/json'
        )
        request.session = {}
        response = verify_code(request)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(json.loads(response.content), {'voter_id': 'hashed_voter_id'})
        self.assertEqual(request.session.get('voter_id'), 'hashed_voter_id')
        self.assertTrue(request.session.get('voter_verified'))

    def test_post_form_encoded_code_supported(self):
        from sa_vote.views import verify_code
        cache.set('voter_code:123456', 'hashed_form_id', timeout=1800)

        request = self.factory.post(
            '/vote/verify-code',
            data={'code': '123456'}
        )
        request.session = {}
        response = verify_code(request)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(request.session.get('voter_id'), 'hashed_form_id')
        self.assertTrue(request.session.get('voter_verified'))

    def test_rate_limit_blocks_excessive_verify_requests(self):
        from sa_vote.views import verify_code
        cache.set('voter_code:123456', 'hashed_id', timeout=1800)

        for _ in range(10):
            request = self.factory.post(
                '/vote/verify-code',
                data={'code': 'wrong'},
                REMOTE_ADDR='198.51.100.2'
            )
            request.session = {}
            response = verify_code(request)
            self.assertEqual(response.status_code, 404)

        # 11th request from same IP should be blocked with 429
        request = self.factory.post(
            '/vote/verify-code',
            data={'code': '123456'},
            REMOTE_ADDR='198.51.100.2'
        )
        request.session = {}
        response = verify_code(request)
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.headers.get('Retry-After'), '60')


class GenerateCodeUnitTests(SimpleTestCase):
    """Tests for the /vote/generate-code endpoint."""

    def setUp(self):
        self.factory = RequestFactory()
        cache.clear()

    @patch('sa_vote.views.send_verification_sms')
    def test_disabled_by_default_returns_404_without_sending_sms(self, mock_sms):
        from sa_vote.views import generate_code
        request = self.factory.post(
            '/vote/generate-code',
            data=json.dumps({'phone_number': '555-123-4567'}),
            content_type='application/json'
        )
        response = generate_code(request)
        self.assertEqual(response.status_code, 404)
        mock_sms.assert_not_called()

    @override_settings(ENABLE_SMS_VOTER_CODES=True)
    def test_non_post_returns_405(self):
        from sa_vote.views import generate_code
        request = self.factory.get('/vote/generate-code')
        response = generate_code(request)
        self.assertEqual(response.status_code, 405)

    @override_settings(ENABLE_SMS_VOTER_CODES=True)
    def test_missing_phone_number_returns_400(self):
        from sa_vote.views import generate_code
        request = self.factory.post(
            '/vote/generate-code',
            data=json.dumps({}),
            content_type='application/json'
        )
        response = generate_code(request)
        self.assertEqual(response.status_code, 400)
        data = json.loads(response.content)
        self.assertIn('error', data)

    @override_settings(ENABLE_SMS_VOTER_CODES=True)
    def test_invalid_phone_number_returns_400(self):
        from sa_vote.views import generate_code
        request = self.factory.post(
            '/vote/generate-code',
            data=json.dumps({'phone_number': 'no-digits-here'}),
            content_type='application/json'
        )
        response = generate_code(request)
        self.assertEqual(response.status_code, 400)

    @override_settings(ENABLE_SMS_VOTER_CODES=True)
    @patch('sa_util.api.ShareaboutsApi.get')
    def test_already_voted_phone_number_returns_403(self, mock_get):
        from sa_vote.views import generate_code
        mock_get.return_value = {'metadata': {'length': 1}, 'results': [{'id': 10}]}

        request = self.factory.post(
            '/vote/generate-code',
            data=json.dumps({'phone_number': '555-123-4567'}),
            content_type='application/json'
        )
        response = generate_code(request)
        self.assertEqual(response.status_code, 403)
        data = json.loads(response.content)
        self.assertIn('already been submitted', data.get('error', ''))

    @override_settings(ENABLE_SMS_VOTER_CODES=True)
    @patch('sa_util.api.ShareaboutsApi.get')
    def test_upstream_api_failure_returns_502(self, mock_get):
        from sa_vote.views import generate_code
        mock_get.side_effect = Exception('Upstream timeout')

        request = self.factory.post(
            '/vote/generate-code',
            data=json.dumps({'phone_number': '555-123-4567'}),
            content_type='application/json'
        )
        response = generate_code(request)
        self.assertEqual(response.status_code, 502)

    @override_settings(ENABLE_SMS_VOTER_CODES=True)
    @patch('sa_vote.views.send_verification_sms')
    @patch('sa_util.api.ShareaboutsApi.get')
    def test_successful_generation_stores_in_cache_and_sends_sms(self, mock_get, mock_sms):
        from sa_vote.views import generate_code, normalize_phone_number
        mock_get.return_value = {'metadata': {'length': 0}, 'results': []}

        request = self.factory.post(
            '/vote/generate-code',
            data=json.dumps({'phone_number': '555-123-4567', 'country_code': '1'}),
            content_type='application/json'
        )
        response = generate_code(request)
        self.assertEqual(response.status_code, 201)
        data = json.loads(response.content)
        self.assertEqual(data.get('status'), 'success')

        # Verify SMS was dispatched
        mock_sms.assert_called_once()
        sent_phone, sent_code = mock_sms.call_args[0]
        self.assertEqual(sent_phone, '+15551234567')
        self.assertEqual(len(sent_code), 6)

        # Verify cache has voter_code mapped to hashed phone
        expected_hash = sha256('+15551234567'.encode('utf-8')).hexdigest()
        self.assertEqual(cache.get(f'voter_code:{sent_code}'), expected_hash)

    @override_settings(ENABLE_SMS_VOTER_CODES=True)
    @patch('sa_vote.views.send_verification_sms')
    @patch('sa_util.api.ShareaboutsApi.get')
    def test_twilio_failure_returns_502(self, mock_get, mock_sms):
        from sa_vote.views import generate_code
        mock_get.return_value = {'metadata': {'length': 0}, 'results': []}
        mock_sms.side_effect = Exception('Twilio authentication failed')

        request = self.factory.post(
            '/vote/generate-code',
            data=json.dumps({'phone_number': '555-123-4567'}),
            content_type='application/json'
        )
        response = generate_code(request)
        self.assertEqual(response.status_code, 502)
        data = json.loads(response.content)
        self.assertIn('Failed to send verification SMS', data.get('error', ''))

    @override_settings(ENABLE_SMS_VOTER_CODES=True)
    @patch('sa_vote.views.send_verification_sms')
    @patch('sa_util.api.ShareaboutsApi.get')
    def test_rate_limit_blocks_excessive_requests(self, mock_get, mock_sms):
        from sa_vote.views import generate_code
        mock_get.return_value = {'metadata': {'length': 0}, 'results': []}

        for i in range(2):
            request = self.factory.post(
                '/vote/generate-code',
                data=json.dumps({'phone_number': f'555-123-{i:04d}'}),
                content_type='application/json',
                REMOTE_ADDR='198.51.100.1'
            )
            response = generate_code(request)
            self.assertEqual(response.status_code, 201)

        # 3rd request from same IP should be blocked with 429
        request = self.factory.post(
            '/vote/generate-code',
            data=json.dumps({'phone_number': '555-123-9999'}),
            content_type='application/json',
            REMOTE_ADDR='198.51.100.1'
        )
        response = generate_code(request)
        self.assertEqual(response.status_code, 429)
        self.assertEqual(response.headers.get('Retry-After'), '60')


class AdminGenerateCodeUnitTests(SimpleTestCase):
    """Tests for the /vote/admin/generate-code endpoint."""

    def setUp(self):
        self.factory = RequestFactory()
        cache.clear()

    def test_non_post_returns_405(self):
        from sa_vote.views import admin_generate_code
        request = self.factory.get('/vote/admin/generate-code')
        response = admin_generate_code(request)
        self.assertEqual(response.status_code, 405)

    def test_anonymous_unauthorized_user_returns_401(self):
        from sa_vote.views import admin_generate_code
        request = self.factory.post('/vote/admin/generate-code')
        request.user = AnonymousUser()
        response = admin_generate_code(request)
        self.assertEqual(response.status_code, 401)

    @patch('sa_util.api.ShareaboutsApi.current_user')
    @patch.dict(os.environ, {
        'SHAREABOUTS__BALLOT__VOTER_SUPPORT_GROUP': 'voter_support_admin',
    })
    @override_settings(SHAREABOUTS={
        **settings.SHAREABOUTS,
        'DATASET_ROOT': 'http://localtest/api/v2/testowner/datasets/testdataset',
    })
    def test_shareabouts_voter_support_user_generates_code(self, mock_current_user):
        from sa_vote.views import admin_generate_code
        mock_current_user.return_value = {
            'username': 'voter_support_user',
            'groups': [
                {
                    'name': 'voter_support_admin',
                    'dataset': 'http://localtest/api/v2/testowner/datasets/testdataset',
                }
            ]
        }

        request = self.factory.post('/vote/admin/generate-code')
        request.user = AnonymousUser()
        response = admin_generate_code(request)
        self.assertEqual(response.status_code, 201)
        data = json.loads(response.content)
        code = data.get('code')
        self.assertIsNotNone(code)
        self.assertEqual(len(code), 6)

    @patch('sa_util.api.ShareaboutsApi.current_user')
    @patch.dict(os.environ, {
        'SHAREABOUTS__BALLOT__VOTER_SUPPORT_GROUP': 'voter_support_admin',
    })
    @override_settings(SHAREABOUTS={
        **settings.SHAREABOUTS,
        'DATASET_ROOT': 'http://localtest/api/v2/testowner/datasets/testdataset',
    })
    def test_shareabouts_voter_support_user_other_dataset_returns_403(self, mock_current_user):
        from sa_vote.views import admin_generate_code
        mock_current_user.return_value = {
            'username': 'voter_support_user',
            'groups': [
                {
                    'name': 'voter_support_admin',
                    'dataset': 'http://localtest/api/v2/testowner/datasets/otherdataset',
                }
            ]
        }

        request = self.factory.post('/vote/admin/generate-code')
        request.user = AnonymousUser()
        response = admin_generate_code(request)
        self.assertEqual(response.status_code, 403)

    @patch('sa_util.api.ShareaboutsApi.current_user')
    @patch.dict(os.environ, {
        'SHAREABOUTS__BALLOT__VOTER_SUPPORT_GROUP': 'voter_support_admin',
    })
    @override_settings(SHAREABOUTS={
        **settings.SHAREABOUTS,
        'DATASET_ROOT': 'http://localtest/api/v2/testowner/datasets/testdataset',
    })
    def test_shareabouts_non_voter_support_user_returns_403(self, mock_current_user):
        from sa_vote.views import admin_generate_code
        mock_current_user.return_value = {
            'username': 'regular_user',
            'groups': [
                {
                    'name': 'other_group',
                    'dataset': 'http://localtest/api/v2/testowner/datasets/testdataset',
                }
            ]
        }

        request = self.factory.post('/vote/admin/generate-code')
        request.user = AnonymousUser()
        response = admin_generate_code(request)
        self.assertEqual(response.status_code, 403)


class SendVerificationSmsUnitTests(SimpleTestCase):
    """Unit tests for send_verification_sms helper."""

    @override_settings(TWILIO_ACCOUNT_SID='', TWILIO_API_KEY='', TWILIO_API_SECRET='', TWILIO_PHONE_NUMBER='')
    def test_missing_settings_raises_improperly_configured(self):
        from sa_vote.views import send_verification_sms
        from django.core.exceptions import ImproperlyConfigured
        with self.assertRaises(ImproperlyConfigured):
            send_verification_sms('+15551234567', 'a1b2c3')

    def test_missing_each_individual_setting_raises_improperly_configured(self):
        from sa_vote.views import send_verification_sms
        from django.core.exceptions import ImproperlyConfigured
        valid = {
            'TWILIO_ACCOUNT_SID': 'AC123',
            'TWILIO_API_KEY': 'SK123',
            'TWILIO_API_SECRET': 'secret456',
            'TWILIO_PHONE_NUMBER': '+15550000000',
        }
        for key in valid:
            missing_config = valid.copy()
            missing_config[key] = ''
            with self.settings(**missing_config):
                with self.assertRaises(ImproperlyConfigured):
                    send_verification_sms('+15551234567', 'a1b2c3')

    @override_settings(TWILIO_ACCOUNT_SID='AC123', TWILIO_API_KEY='SK123', TWILIO_API_SECRET='secret456', TWILIO_PHONE_NUMBER='+15550000000')
    @patch('twilio.rest.Client')
    def test_calls_twilio_client_messages_create(self, mock_twilio_client):
        from sa_vote.views import send_verification_sms
        mock_instance = MagicMock()
        mock_twilio_client.return_value = mock_instance

        send_verification_sms('+15551234567', 'a1b2c3')

        mock_twilio_client.assert_called_once_with('SK123', 'secret456', account_sid='AC123')
        mock_instance.messages.create.assert_called_once_with(
            body="Hi, it's Poe Public on behalf of Ideas in Action! Your voter code is: A1B2C3. This code will expire in 30 minutes.\n\n@participate.boston.gov #A1B2C3",
            from_='+15550000000',
            to='+15551234567',
        )


@override_settings(DEBUG=True)
class VerifyCodeTestIntegrationTests(SimpleTestCase):
    """
    Integration tests hitting the actual URL routing via Django test Client.
    """

    def setUp(self):
        cache.clear()

    def test_valid_code_sets_session_via_url(self):
        client = Client()
        response = client.get('/vote/verify-code-test', {'code': '123456'})
        self.assertEqual(response.status_code, 204)
        self.assertTrue(client.session.get('voter_verified'))
        self.assertIsNotNone(client.session.get('voter_id'))

    def test_invalid_code_via_url(self):
        client = Client()
        response = client.get('/vote/verify-code-test', {'code': 'bad'})
        self.assertEqual(response.status_code, 404)

    def test_unverify_clears_session_via_url(self):
        client = Client()
        # Verify first
        response = client.get('/vote/verify-code-test', {'code': '123456'})
        self.assertEqual(response.status_code, 204)
        self.assertTrue(client.session.get('voter_verified'))

        # Then unverify
        response = client.get('/vote/unverify')
        self.assertEqual(response.status_code, 204)
        self.assertIsNone(client.session.get('voter_id'))
        self.assertIsNone(client.session.get('voter_verified'))

    @override_settings(ENABLE_SMS_VOTER_CODES=True)
    @patch('sa_vote.views.send_verification_sms')
    @patch('sa_util.api.ShareaboutsApi.get')
    def test_generate_and_verify_code_flow_via_urls(self, mock_get, mock_sms):
        mock_get.return_value = {'metadata': {'length': 0}, 'results': []}

        client = Client()
        gen_res = client.post(
            '/vote/generate-code',
            data=json.dumps({'phone_number': '555-987-6543'}),
            content_type='application/json'
        )
        self.assertEqual(gen_res.status_code, 201)

        # Extract generated code from mock_sms
        _, sent_code = mock_sms.call_args[0]

        # Verify code
        ver_res = client.post(
            '/vote/verify-code',
            data=json.dumps({'code': sent_code}),
            content_type='application/json'
        )
        self.assertEqual(ver_res.status_code, 200)
        self.assertTrue(client.session.get('voter_verified'))
        expected_hash = sha256('+15559876543'.encode('utf-8')).hexdigest()
        self.assertEqual(client.session.get('voter_id'), expected_hash)


class ShareaboutsApiTests(SimpleTestCase):
    """Unit tests for the ShareaboutsApi client extensions."""

    def setUp(self):
        self.factory = RequestFactory()

    def test_missing_request_and_sessioninfo_raises_value_error(self):
        from sa_util.api import ShareaboutsApi
        with self.assertRaises(ValueError):
            ShareaboutsApi(dataset_root='http://example.com/owner/datasets/test/')

    def test_api_key_header_attached_to_session(self):
        from sa_util.api import ShareaboutsApi
        api = ShareaboutsApi(dataset_root='http://example.com/owner/datasets/test/', sessioninfo={}, api_key='test-key-123')
        self.assertEqual(api.session.headers.get('X-Shareabouts-Key'), 'test-key-123')

    @patch('requests.Session.get')
    def test_get_returns_json_on_200(self, mock_get):
        from sa_util.api import ShareaboutsApi
        mock_get.return_value.status_code = 200
        mock_get.return_value.json.return_value = {'key': 'value'}

        api = ShareaboutsApi(dataset_root='http://example.com/owner/datasets/test/', sessioninfo={})
        result = api.get('test-resource')
        self.assertEqual(result, {'key': 'value'})

    @patch('requests.Session.get')
    def test_get_returns_default_on_404(self, mock_get):
        from sa_util.api import ShareaboutsApi
        mock_get.return_value.status_code = 404

        api = ShareaboutsApi(dataset_root='http://example.com/owner/datasets/test/', sessioninfo={})
        result = api.get('missing-resource', default=None)
        self.assertIsNone(result)

    @patch('requests.Session.post')
    def test_create_returns_json_on_201(self, mock_post):
        from sa_util.api import ShareaboutsApi
        mock_post.return_value.status_code = 201
        mock_post.return_value.content = b'{"id": 1}'
        mock_post.return_value.json.return_value = {'id': 1}

        api = ShareaboutsApi(dataset_root='http://example.com/owner/datasets/test/', sessioninfo={})
        result = api.create('places/1/ballots', json={'data': 'test'})
        self.assertEqual(result, {'id': 1})

    @patch('requests.Session.post')
    def test_create_sets_silent_header_when_true(self, mock_post):
        from sa_util.api import ShareaboutsApi
        mock_post.return_value.status_code = 204
        mock_post.return_value.content = b''
        api = ShareaboutsApi(dataset_root='http://example.com/owner/datasets/test/', sessioninfo={})
        result = api.create('places/1/ballots', json={'data': 'test'}, silent=True)

        mock_post.assert_called_once()
        _, kwargs = mock_post.call_args
        self.assertEqual(kwargs.get('headers', {}).get('X-Shareabouts-Silent'), 'true')
        self.assertIsNone(result)


class BallotFromConfigTests(SimpleTestCase):
    """Unit tests for Ballot.from_config and slugs property."""

    def test_ballot_from_config_loads_proposals_and_slugs(self):
        from sa_vote.ballots import Ballot
        from sa_util.config import get_shareabouts_config
        config = get_shareabouts_config()
        ballot = Ballot.from_config(config)
        self.assertIn('immigration-legal-defense', ballot.slugs)
        self.assertIn('neighborhood-fresh-food', ballot.slugs)


class SubmitBallotTests(SimpleTestCase):
    """Unit and functional tests for the /vote/api/submit-ballot endpoint."""

    def setUp(self):
        self.factory = RequestFactory()
        self.valid_payload = {'proposals': ['immigration-legal-defense']}

    def test_get_request_returns_405(self):
        from sa_vote.views import submit_ballot
        request = self.factory.get('/vote/api/submit-ballot')
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = submit_ballot(request)
        self.assertEqual(response.status_code, 405)

    def test_unverified_session_returns_403(self):
        from sa_vote.views import submit_ballot
        request = self.factory.post(
            '/vote/api/submit-ballot',
            data=json.dumps(self.valid_payload),
            content_type='application/json'
        )
        request.session = {}
        response = submit_ballot(request)
        self.assertEqual(response.status_code, 403)
        data = json.loads(response.content)
        self.assertIn('error', data)

    def test_invalid_json_returns_400(self):
        from sa_vote.views import submit_ballot
        request = self.factory.post(
            '/vote/api/submit-ballot',
            data='not valid json',
            content_type='application/json'
        )
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = submit_ballot(request)
        self.assertEqual(response.status_code, 400)
        data = json.loads(response.content)
        self.assertIn('error', data)

    def test_empty_proposals_returns_400(self):
        from sa_vote.views import submit_ballot
        request = self.factory.post(
            '/vote/api/submit-ballot',
            data=json.dumps({'proposals': []}),
            content_type='application/json'
        )
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = submit_ballot(request)
        self.assertEqual(response.status_code, 400)
        data = json.loads(response.content)
        self.assertIn('error', data)

    def test_more_than_five_proposals_returns_400(self):
        from sa_vote.views import submit_ballot
        request = self.factory.post(
            '/vote/api/submit-ballot',
            data=json.dumps({'proposals': ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']}),
            content_type='application/json'
        )
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = submit_ballot(request)
        self.assertEqual(response.status_code, 400)
        data = json.loads(response.content)
        self.assertIn('error', data)

    def test_duplicate_proposals_in_payload_returns_400(self):
        from sa_vote.views import submit_ballot
        request = self.factory.post(
            '/vote/api/submit-ballot',
            data=json.dumps({'proposals': ['immigration-legal-defense', 'immigration-legal-defense']}),
            content_type='application/json'
        )
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = submit_ballot(request)
        self.assertEqual(response.status_code, 400)
        data = json.loads(response.content)
        self.assertIn('error', data)

    def test_invalid_proposal_slug_returns_400(self):
        from sa_vote.views import submit_ballot
        request = self.factory.post(
            '/vote/api/submit-ballot',
            data=json.dumps({'proposals': ['invalid-slug-xyz']}),
            content_type='application/json'
        )
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = submit_ballot(request)
        self.assertEqual(response.status_code, 400)
        data = json.loads(response.content)
        self.assertIn('error', data)

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_duplicate_ballot_upstream_returns_409(self, mock_get):
        from sa_vote.views import submit_ballot
        mock_get.return_value = {
            'metadata': {'length': 1},
            'results': [{'id': 100, 'voter_id': 'test_hash'}]
        }

        request = self.factory.post(
            '/vote/api/submit-ballot',
            data=json.dumps(self.valid_payload),
            content_type='application/json'
        )
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = submit_ballot(request)
        self.assertEqual(response.status_code, 409)
        data = json.loads(response.content)
        self.assertIn('error', data)

    @patch('sa_util.api.ShareaboutsApi.create')
    @patch('sa_util.api.ShareaboutsApi.get')
    def test_successful_ballot_submission_returns_201_and_preserves_session(self, mock_get, mock_create):
        from sa_vote.views import submit_ballot
        mock_get.return_value = {'metadata': {'length': 0}, 'results': []}
        mock_create.return_value = {'id': 1}

        request = self.factory.post(
            '/vote/api/submit-ballot',
            data=json.dumps(self.valid_payload),
            content_type='application/json'
        )
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = submit_ballot(request)

        self.assertEqual(response.status_code, 201)
        data = json.loads(response.content)
        self.assertEqual(data.get('status'), 'success')

        # Verify session is still intact for survey
        self.assertTrue(request.session.get('voter_verified'))
        self.assertEqual(request.session.get('voter_id'), 'test_hash')

        # Verify payload sent to create
        mock_create.assert_called_once()
        args, kwargs = mock_create.call_args
        sent_payload = kwargs.get('json')
        self.assertEqual(sent_payload['voter_id'], 'test_hash')
        self.assertEqual(sent_payload['anonymous_proposals'], ['immigration-legal-defense'])
        self.assertIn('lang', sent_payload)


class SubmitSurveyTests(SimpleTestCase):
    """Unit and functional tests for the /vote/api/submit-survey endpoint."""

    def setUp(self):
        self.factory = RequestFactory()
        self.valid_payload = {'anonymous_age': 30, 'anonymous_neighborhood': 'Dorchester', 'anonymous_income': '50k-75k', 'private_email': 'test@example.com'}

    def test_get_request_returns_405(self):
        from sa_vote.views import submit_survey
        request = self.factory.get('/vote/api/submit-survey')
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = submit_survey(request)
        self.assertEqual(response.status_code, 405)

    def test_unverified_session_returns_403(self):
        from sa_vote.views import submit_survey
        request = self.factory.post(
            '/vote/api/submit-survey',
            data=json.dumps(self.valid_payload),
            content_type='application/json'
        )
        request.session = {}
        response = submit_survey(request)
        self.assertEqual(response.status_code, 403)
        data = json.loads(response.content)
        self.assertIn('error', data)

    def test_invalid_json_returns_400(self):
        from sa_vote.views import submit_survey
        request = self.factory.post(
            '/vote/api/submit-survey',
            data='not valid json',
            content_type='application/json'
        )
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = submit_survey(request)
        self.assertEqual(response.status_code, 400)

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_duplicate_survey_upstream_returns_409(self, mock_get):
        from sa_vote.views import submit_survey
        mock_get.return_value = {
            'metadata': {'length': 1},
            'results': [{'id': 200, 'voter_id': 'test_hash'}]
        }

        request = self.factory.post(
            '/vote/api/submit-survey',
            data=json.dumps(self.valid_payload),
            content_type='application/json'
        )
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = submit_survey(request)
        self.assertEqual(response.status_code, 409)
        data = json.loads(response.content)
        self.assertIn('error', data)

    @patch('sa_util.api.ShareaboutsApi.create')
    @patch('sa_util.api.ShareaboutsApi.get')
    def test_successful_survey_submission_sends_data_and_invalidates_session(self, mock_get, mock_create):
        from sa_vote.views import submit_survey
        mock_get.return_value = {'metadata': {'length': 0}, 'results': []}
        mock_create.return_value = {'id': 2}

        request = self.factory.post(
            '/vote/api/submit-survey',
            data=json.dumps(self.valid_payload),
            content_type='application/json'
        )
        request.session = {'voter_verified': True, 'voter_id': 'test_hash', 'voter_auth_method': 'strivacity'}
        response = submit_survey(request)

        self.assertEqual(response.status_code, 201)
        data = json.loads(response.content)
        self.assertEqual(data.get('status'), 'success')

        # Verify session is invalidated without touching external IdP state
        self.assertNotIn('voter_verified', request.session)
        self.assertNotIn('voter_id', request.session)
        self.assertNotIn('voter_auth_method', request.session)

        # Verify payload sent to create
        mock_create.assert_called_once()
        args, kwargs = mock_create.call_args
        sent_payload = kwargs.get('json')
        self.assertEqual(sent_payload['voter_id'], 'test_hash')
        self.assertEqual(sent_payload['anonymous_age'], 30)
        self.assertEqual(sent_payload['anonymous_neighborhood'], 'Dorchester')
        self.assertEqual(sent_payload['anonymous_income'], '50k-75k')
        self.assertEqual(sent_payload['private_email'], 'test@example.com')
        self.assertIn('lang', sent_payload)


class CheckBallotTests(SimpleTestCase):
    """Unit and functional tests for the /vote/api/check-ballot endpoint."""

    def setUp(self):
        self.factory = RequestFactory()

    def test_unverified_session_returns_403(self):
        from sa_vote.views import check_ballot
        request = self.factory.get('/vote/api/check-ballot')
        request.session = {}
        response = check_ballot(request)
        self.assertEqual(response.status_code, 403)
        data = json.loads(response.content)
        self.assertIn('error', data)

    def test_unverified_session_missing_voter_id_returns_403(self):
        from sa_vote.views import check_ballot
        request = self.factory.get('/vote/api/check-ballot')
        request.session = {'voter_verified': True}
        response = check_ballot(request)
        self.assertEqual(response.status_code, 403)
        data = json.loads(response.content)
        self.assertIn('error', data)

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_upstream_api_failure_returns_502(self, mock_get):
        from sa_vote.views import check_ballot
        mock_get.side_effect = Exception('Upstream timeout')

        request = self.factory.get('/vote/api/check-ballot')
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = check_ballot(request)
        self.assertEqual(response.status_code, 502)
        data = json.loads(response.content)
        self.assertIn('Failed to query API server', data.get('error', ''))

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_ballot_exists_returns_true(self, mock_get):
        from sa_vote.views import check_ballot
        mock_get.return_value = {
            'metadata': {'length': 1},
            'results': [{'id': 100, 'voter_id': 'test_hash'}]
        }

        request = self.factory.get('/vote/api/check-ballot')
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = check_ballot(request)
        self.assertEqual(response.status_code, 200)
        data = json.loads(response.content)
        self.assertEqual(data, {'exists': True})
        mock_get.assert_called_once_with('ballots', voter_id='test_hash')

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_ballot_does_not_exist_returns_false(self, mock_get):
        from sa_vote.views import check_ballot
        mock_get.return_value = {
            'metadata': {'length': 0},
            'results': []
        }

        request = self.factory.get('/vote/api/check-ballot')
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = check_ballot(request)
        self.assertEqual(response.status_code, 200)
        data = json.loads(response.content)
        self.assertEqual(data, {'exists': False})
        mock_get.assert_called_once_with('ballots', voter_id='test_hash')

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_processing_error_returns_500(self, mock_get):
        from sa_vote.views import check_ballot
        mock_get.return_value = {'results': 12345}

        request = self.factory.get('/vote/api/check-ballot')
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = check_ballot(request)
        self.assertEqual(response.status_code, 500)
        data = json.loads(response.content)
        self.assertIn('Failed to process existing ballots', data.get('error', ''))


class CheckSurveyTests(SimpleTestCase):
    """Unit and functional tests for the /vote/api/check-survey endpoint."""

    def setUp(self):
        self.factory = RequestFactory()

    def test_unverified_session_returns_403(self):
        from sa_vote.views import check_survey
        request = self.factory.get('/vote/api/check-survey')
        request.session = {}
        response = check_survey(request)
        self.assertEqual(response.status_code, 403)
        data = json.loads(response.content)
        self.assertIn('error', data)

    def test_unverified_session_missing_voter_id_returns_403(self):
        from sa_vote.views import check_survey
        request = self.factory.get('/vote/api/check-survey')
        request.session = {'voter_verified': True}
        response = check_survey(request)
        self.assertEqual(response.status_code, 403)
        data = json.loads(response.content)
        self.assertIn('error', data)

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_upstream_api_failure_returns_502(self, mock_get):
        from sa_vote.views import check_survey
        mock_get.side_effect = Exception('Upstream timeout')

        request = self.factory.get('/vote/api/check-survey')
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = check_survey(request)
        self.assertEqual(response.status_code, 502)
        data = json.loads(response.content)
        self.assertIn('Failed to query API server', data.get('error', ''))

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_survey_exists_returns_true(self, mock_get):
        from sa_vote.views import check_survey
        mock_get.return_value = {
            'metadata': {'length': 1},
            'results': [{'id': 200, 'voter_id': 'test_hash'}]
        }

        request = self.factory.get('/vote/api/check-survey')
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = check_survey(request)
        self.assertEqual(response.status_code, 200)
        data = json.loads(response.content)
        self.assertEqual(data, {'exists': True})
        mock_get.assert_called_once_with('surveys', voter_id='test_hash')

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_survey_does_not_exist_returns_false(self, mock_get):
        from sa_vote.views import check_survey
        mock_get.return_value = {
            'metadata': {'length': 0},
            'results': []
        }

        request = self.factory.get('/vote/api/check-survey')
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = check_survey(request)
        self.assertEqual(response.status_code, 200)
        data = json.loads(response.content)
        self.assertEqual(data, {'exists': False})
        mock_get.assert_called_once_with('surveys', voter_id='test_hash')

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_processing_error_returns_500(self, mock_get):
        from sa_vote.views import check_survey
        mock_get.return_value = {'results': 12345}

        request = self.factory.get('/vote/api/check-survey')
        request.session = {'voter_verified': True, 'voter_id': 'test_hash'}
        response = check_survey(request)
        self.assertEqual(response.status_code, 500)
        data = json.loads(response.content)
        self.assertIn('Failed to process existing surveys', data.get('error', ''))


@override_settings(DEBUG=True)
class SubmitIntegrationTests(SimpleTestCase):
    """Integration tests via Django test client testing URL routing and end-to-end flows."""

    @patch('sa_util.api.ShareaboutsApi.create')
    @patch('sa_util.api.ShareaboutsApi.get')
    def test_full_ballot_and_survey_flow_via_client(self, mock_get, mock_create):
        mock_get.return_value = {'metadata': {'length': 0}, 'results': []}
        mock_create.return_value = {'id': 1}

        client = Client()
        # Verify code first using verify-code-test
        v_res = client.get('/vote/verify-code-test', {'code': '123456'})
        self.assertEqual(v_res.status_code, 204)
        self.assertTrue(client.session.get('voter_verified'))

        # Submit ballot
        b_res = client.post(
            '/vote/api/submit-ballot',
            data=json.dumps({'proposals': ['immigration-legal-defense']}),
            content_type='application/json'
        )
        self.assertEqual(b_res.status_code, 201)
        self.assertTrue(client.session.get('voter_verified'))

        # Submit survey
        s_res = client.post(
            '/vote/api/submit-survey',
            data=json.dumps({'age': 25, 'ethnicity': ['Asian']}),
            content_type='application/json'
        )
        self.assertEqual(s_res.status_code, 201)

        # Verified session is now cleared
        self.assertIsNone(client.session.get('voter_verified'))
        self.assertIsNone(client.session.get('voter_id'))

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_check_ballot_via_client(self, mock_get):
        client = Client()

        # Unverified request returns 403
        res_unverified = client.get('/vote/api/check-ballot')
        self.assertEqual(res_unverified.status_code, 403)

        # Verify session
        v_res = client.get('/vote/verify-code-test', {'code': '123456'})
        self.assertEqual(v_res.status_code, 204)

        # When ballot does not exist
        mock_get.return_value = {'metadata': {'length': 0}, 'results': []}
        res_not_found = client.get('/vote/api/check-ballot')
        self.assertEqual(res_not_found.status_code, 200)
        self.assertEqual(json.loads(res_not_found.content), {'exists': False})

        # When ballot exists
        mock_get.return_value = {'metadata': {'length': 1}, 'results': [{'id': 100}]}
        res_found = client.get('/vote/api/check-ballot')
        self.assertEqual(res_found.status_code, 200)
        self.assertEqual(json.loads(res_found.content), {'exists': True})

    @patch('sa_util.api.ShareaboutsApi.get')
    def test_check_survey_via_client(self, mock_get):
        client = Client()

        # Unverified request returns 403
        res_unverified = client.get('/vote/api/check-survey')
        self.assertEqual(res_unverified.status_code, 403)

        # Verify session
        v_res = client.get('/vote/verify-code-test', {'code': '123456'})
        self.assertEqual(v_res.status_code, 204)

        # When survey does not exist
        mock_get.return_value = {'metadata': {'length': 0}, 'results': []}
        res_not_found = client.get('/vote/api/check-survey')
        self.assertEqual(res_not_found.status_code, 200)
        self.assertEqual(json.loads(res_not_found.content), {'exists': False})

        # When survey exists
        mock_get.return_value = {'metadata': {'length': 1}, 'results': [{'id': 200}]}
        res_found = client.get('/vote/api/check-survey')
        self.assertEqual(res_found.status_code, 200)
        self.assertEqual(json.loads(res_found.content), {'exists': True})


class UnverifyTests(SimpleTestCase):
    """Unit tests for the /vote/unverify endpoint."""

    def test_unverify_clears_voter_session_keys_including_auth_method(self):
        from sa_vote.views import unverify
        request = RequestFactory().post('/vote/unverify')
        request.session = {
            'voter_id': 'user-sub-1234',
            'voter_verified': True,
            'voter_auth_method': 'strivacity',
            'unrelated_key': 'keep-me',
        }

        response = unverify(request)
        self.assertEqual(response.status_code, 204)
        self.assertNotIn('voter_id', request.session)
        self.assertNotIn('voter_verified', request.session)
        self.assertNotIn('voter_auth_method', request.session)
        self.assertEqual(request.session.get('unrelated_key'), 'keep-me')


class StrivacitySessionTests(SimpleTestCase):
    """Unit tests for the Strivacity ID token verification and session bridge."""

    ISSUER = 'https://strivacity-dev.boston.gov'
    CLIENT_ID = 'test-client-id'

    @classmethod
    def setUpClass(cls):
        super().setUpClass()
        from cryptography.hazmat.primitives.asymmetric import rsa
        cls.private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        cls.public_key = cls.private_key.public_key()
        cls.wrong_private_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)

    def setUp(self):
        cache.clear()

    def _make_token(self, claims=None, key=None):
        import time
        import jwt
        now = int(time.time())
        payload = {
            'iss': self.ISSUER,
            'aud': self.CLIENT_ID,
            'sub': 'user-sub-1234',
            'email': 'voter@example.com',
            'iat': now,
            'exp': now + 300,
        }
        if claims:
            payload.update(claims)
        return jwt.encode(payload, key or self.private_key, algorithm='RS256')

    @override_settings(STRIVACITY_ISSUER=ISSUER, STRIVACITY_CLIENT_ID=CLIENT_ID)
    @patch('sa_util.api.ShareaboutsApi.get')
    @patch('sa_vote.views.get_strivacity_jwks_uri', return_value='https://strivacity-dev.boston.gov/oauth2/jwks')
    @patch('jwt.PyJWKClient')
    def test_valid_id_token_with_trailing_slash_sets_session_and_returns_claims(self, mock_jwk_client, mock_jwks_uri, mock_api_get):
        mock_signing_key = MagicMock()
        mock_signing_key.key = self.public_key
        mock_jwk_client.return_value.get_signing_key_from_jwt.return_value = mock_signing_key
        mock_api_get.side_effect = [
            {'results': []},
            {'results': [{'id': 42}]},
        ]

        token = self._make_token({'iss': f'{self.ISSUER}/', 'account_type': 'guest'})
        client = Client()
        with override_settings(SHAREABOUTS={**settings.SHAREABOUTS, 'BALLOTBOX_KEY': 'test-key'}):
            res = client.post(
                '/vote/session/strivacity',
                data=json.dumps({'id_token': token}),
                content_type='application/json',
            )

        self.assertEqual(res.status_code, 200)
        data = json.loads(res.content)
        self.assertEqual(data['status'], 'ok')
        self.assertEqual(data['voter_id'], 'user-sub-1234')
        self.assertEqual(data['claims']['sub'], 'user-sub-1234')
        self.assertEqual(data['claims']['email'], 'voter@example.com')
        self.assertEqual(data['claims']['account_type'], 'guest')
        self.assertFalse(data['has_voted'])
        self.assertTrue(data['has_survey'])

        self.assertEqual(client.session.get('voter_id'), 'user-sub-1234')
        self.assertTrue(client.session.get('voter_verified'))
        self.assertEqual(client.session.get('voter_auth_method'), 'strivacity')

    @override_settings(STRIVACITY_ISSUER=ISSUER, STRIVACITY_CLIENT_ID=CLIENT_ID)
    @patch('sa_util.api.ShareaboutsApi.get')
    @patch('sa_vote.views.get_strivacity_jwks_uri', return_value='https://strivacity-dev.boston.gov/oauth2/jwks')
    @patch('jwt.PyJWKClient')
    def test_valid_id_token_without_trailing_slash_in_iss(self, mock_jwk_client, mock_jwks_uri, mock_api_get):
        mock_signing_key = MagicMock()
        mock_signing_key.key = self.public_key
        mock_jwk_client.return_value.get_signing_key_from_jwt.return_value = mock_signing_key
        mock_api_get.side_effect = [
            {'results': [{'id': 99}]},
            {'results': []},
        ]

        token = self._make_token({'iss': self.ISSUER})
        client = Client()
        with override_settings(SHAREABOUTS={**settings.SHAREABOUTS, 'BALLOTBOX_KEY': 'test-key'}):
            res = client.post(
                '/vote/session/strivacity',
                data=json.dumps({'id_token': token}),
                content_type='application/json',
            )

        self.assertEqual(res.status_code, 200)
        data = json.loads(res.content)
        self.assertTrue(data['has_voted'])
        self.assertFalse(data['has_survey'])
        self.assertEqual(client.session.get('voter_auth_method'), 'strivacity')

    @override_settings(STRIVACITY_ISSUER=ISSUER, STRIVACITY_CLIENT_ID=CLIENT_ID)
    def test_missing_id_token_returns_403(self):
        client = Client()
        res = client.post(
            '/vote/session/strivacity',
            data=json.dumps({}),
            content_type='application/json',
        )
        self.assertEqual(res.status_code, 403)
        self.assertIsNone(client.session.get('voter_verified'))

    @override_settings(STRIVACITY_ISSUER=ISSUER, STRIVACITY_CLIENT_ID=CLIENT_ID)
    @patch('sa_vote.views.get_strivacity_jwks_uri', return_value='https://strivacity-dev.boston.gov/oauth2/jwks')
    @patch('jwt.PyJWKClient')
    def test_expired_wrong_audience_and_bad_signature_return_403(self, mock_jwk_client, mock_jwks_uri):
        import time
        mock_signing_key = MagicMock()
        mock_signing_key.key = self.public_key
        mock_jwk_client.return_value.get_signing_key_from_jwt.return_value = mock_signing_key

        client = Client()
        bad_tokens = [
            self._make_token({'exp': int(time.time()) - 60}),
            self._make_token({'aud': 'wrong-client'}),
            self._make_token({'iss': 'https://evil.example.com'}),
            self._make_token(key=self.wrong_private_key),
            'not-a-jwt',
        ]
        for bad_token in bad_tokens:
            res = client.post(
                '/vote/session/strivacity',
                data=json.dumps({'id_token': bad_token}),
                content_type='application/json',
            )
            self.assertEqual(res.status_code, 403)
            self.assertIsNone(client.session.get('voter_verified'))
