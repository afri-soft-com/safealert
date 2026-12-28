import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:provider/provider.dart';
import 'package:safealert/providers/auth_provider.dart';
import 'package:safealert/screens/login_screen.dart';
import 'package:safealert/services/api_service.dart';
import 'package:safealert/services/compte_afrisoft_service.dart';
import 'package:safealert/services/local_pin_service.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'mocks.dart';

const _settings = {
  'enabled': true,
  'methods': ['phone', 'google', 'apple'],
  'authorizeUrl': 'https://compte.example/oidc/auth',
  'clientId': 'app1',
  'redirectUri': 'https://api.example/api/auth/afrisoft/retour',
  'scope': 'openid profile phone identities offline_access',
};
const _session = {
  'token': 'jwt-token',
  'user': {'id': 'u1', 'phone': '+243811234567', 'role': 'citizen'},
};

void main() {
  test('off unless the server says otherwise', () {
    expect(AfrisoftConfig.parse({'enabled': false}), isNull);
    expect(AfrisoftConfig.parse({}), isNull);
    expect(AfrisoftConfig.parse({..._settings, 'authorizeUrl': ''}), isNull);
    expect(AfrisoftConfig.parse(_settings), isNotNull);
  });

  test('sign-in address: PKCE as in RFC 7636, every button to the same client', () {
    final c = AfrisoftConfig.parse(_settings)!;
    Map<String, String> q({String? method, String? phone, bool askAgain = false}) => CompteAfrisoftService.signInUri(c,
            verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
            state: 's',
            method: method,
            phone: phone,
            askAgain: askAgain)
        .queryParameters;
    expect(q()['code_challenge'], 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    expect(q()['redirect_uri'], _settings['redirectUri']);
    expect(q().keys, isNot(anyOf(contains('prompt'), contains('direct_sign_in'), contains('login_hint'))));
    expect(q(askAgain: true)['prompt'], 'login');
    expect(q(method: 'google')['direct_sign_in'], 'social:google');
    expect(q(phone: '+243 811 234 567')['login_hint'], '243811234567');
    expect(q(method: 'apple')['client_id'], q(phone: '1')['client_id']);
    expect(CompteAfrisoftService.random(), matches(RegExp(r'^[A-Za-z0-9_-]{43}$')));
  });

  test('return link: another request is refused, cancelling is recognised', () {
    const l = 'safealert://afrisoft';
    expect(CompteAfrisoftService.readReturn('$l?code=abc&state=s', 's'), 'abc');
    expect(() => CompteAfrisoftService.readReturn('$l?code=abc&state=x', 's'), throwsException);
    expect(() => CompteAfrisoftService.readReturn('$l?code=abc', 's'), throwsException);
    expect(CompteAfrisoftService.readReturn('$l?error=access_denied&state=s', 's'), isNull);
    expect(() => CompteAfrisoftService.readReturn('$l?error=server_error&state=s', 's'), throwsException);
  });

  group('login screen', () {
    late FakeApiService api;
    late AuthProvider auth;
    late List<(String?, String?)> opened;

    setUp(() {
      SharedPreferences.setMockInitialValues({});
      api = FakeApiService()..onGet('/auth/afrisoft/config', () => _settings);
      auth = AuthProvider(apiService: api, pinService: LocalPinService(store: MemoryPinStore()));
      opened = [];
      CompteAfrisoftService.authorize = (c, {method, phone}) async {
        opened.add((method, phone));
        return (code: 'c1', verifier: 'v1');
      };
    });
    tearDown(CompteAfrisoftService.resetAuthorize);

    Future<void> open(WidgetTester tester) async {
      tester.view.physicalSize = const Size(800, 1800);
      tester.view.devicePixelRatio = 2;
      addTearDown(tester.view.reset);
      await tester.pumpWidget(ChangeNotifierProvider.value(
        value: auth,
        child: MaterialApp(home: LoginScreen(onSuccess: () {})),
      ));
      await tester.pumpAndSettle();
      await tester.tap(find.byType(Checkbox).first);
      await tester.pumpAndSettle();
    }

    Future<void> press(WidgetTester tester, String label) async {
      await tester.tap(find.text(label).last);
      await tester.pumpAndSettle();
    }

    testWidgets('phone, Google and Apple all lead there', (tester) async {
      api.onPost('/auth/afrisoft', () => throw ApiException('Connexion expirée. Recommencez.', 401));
      for (final (label, expected) in [
        ('Continuer avec Google', ('google', null)),
        ('Continuer avec Apple', ('apple', null)),
        ('Continuer', (null, '+243811234567')),
      ]) {
        await tester.pumpWidget(const SizedBox());
        await open(tester);
        expect(find.textContaining('le même Compte AfriSoft'), findsOneWidget);
        await tester.enterText(find.byType(TextField), '0811234567');
        await press(tester, label);
        expect(opened.last, expected);
        expect(api.lastBody, containsPair('codeVerifier', 'v1'));
        // Refused: the former sign-in comes back.
        expect(find.text('Envoyer le code'), findsOneWidget);
      }
    });

    testWidgets('signed in: goes on to the PIN', (tester) async {
      api.onPost('/auth/afrisoft', () => _session);
      await open(tester);
      await press(tester, 'Continuer avec Google');
      expect(find.text('Enregistrer le PIN'), findsOneWidget);
      expect(auth.phone, '+243811234567');
    });

    testWidgets('cancelled: nothing changes', (tester) async {
      CompteAfrisoftService.authorize = (c, {method, phone}) async => null;
      await open(tester);
      await press(tester, 'Continuer avec Google');
      expect(auth.error, isNull);
      expect(api.lastPath, '/auth/afrisoft/config');
    });

    testWidgets('existing account: linked only if the person agrees', (tester) async {
      api.onPost('/auth/afrisoft', () => throw ApiException('x', 409, {'code': 'consent_required', 'ticket': 't1'}));
      api.onPost('/auth/afrisoft/lier', () => _session);
      await open(tester);
      await press(tester, 'Continuer avec Google');
      await press(tester, 'Annuler');
      expect(api.lastPath, '/auth/afrisoft');
      expect(auth.isAuthenticated, isFalse);
      await press(tester, 'Continuer avec Google');
      await press(tester, 'Relier');
      expect(api.lastPath, '/auth/afrisoft/lier');
      expect(api.lastBody, allOf(containsPair('ticket', 't1'), containsPair('consent', true)));
      expect(find.text('Enregistrer le PIN'), findsOneWidget);
    });

    testWidgets('account unused for long: former sign-in first, then linked', (tester) async {
      api.onPost('/auth/afrisoft', () => throw ApiException('x', 409, {'code': 'proof_required', 'ticket': 't2'}));
      api.onPost('/auth/request-code', () => {'message': 'ok', 'devCode': '654321'});
      api.onPost('/auth/verify-code', () => _session);
      api.onPost('/auth/afrisoft/lier', () => _session);
      await open(tester);
      await tester.enterText(find.byType(TextField), '0811234567');
      await press(tester, 'Continuer');
      await press(tester, 'Continuer'); // in the dialog
      await press(tester, 'Envoyer le code');
      await press(tester, 'Vérifier');
      expect(api.lastPath, '/auth/afrisoft/lier');
      expect(api.lastBody, containsPair('ticket', 't2'));
      expect(find.text('Enregistrer le PIN'), findsOneWidget);
    });

    testWidgets('off or down: former sign-in, nothing announced', (tester) async {
      api.onGet('/auth/afrisoft/config', () => {'enabled': false});
      api.onPost('/auth/request-code', () => {'message': 'ok', 'smsEnvoye': true});
      await open(tester);
      expect(find.textContaining('Compte AfriSoft'), findsNothing);
      expect(find.text('Continuer avec Apple'), findsNothing);
      await tester.enterText(find.byType(TextField), '0811234567');
      await press(tester, 'Envoyer le code');
      expect(opened, isEmpty);
      expect(api.lastPath, '/auth/request-code');
    });
  });
}
