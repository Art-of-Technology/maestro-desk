"""Checks for the parts of the service that need no model: run with
   python3 translate/test_server.py"""
import os
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import server  # noqa: E402


class Startup(unittest.TestCase):
    def test_optional_storage_failure_keeps_baseline_translation_ready(self):
        with patch.object(server, 'Engine') as engine, patch('packages.Installer', side_effect=OSError('Storage unavailable')), \
                patch.object(server, 'READY', server.threading.Event()), patch.object(server, 'INSTALLER', None), \
                patch.object(server, 'ENGINE', None), patch.object(server.time, 'sleep', side_effect=KeyboardInterrupt):
            with self.assertRaises(KeyboardInterrupt):
                server.load()
            engine.return_value.check_models.assert_called_once()
            self.assertTrue(server.READY.is_set())
            self.assertIsNone(server.INSTALLER)


class FakeEngine(server.Engine):
    """An Engine whose 'model' is a function, so the batching, the retry and
    the safety flags can be checked without CTranslate2."""

    def __init__(self, model, pairs=(("es", "en"), ("en", "fi"))):
        self.pairs = {pair: None for pair in pairs}
        self.terms = server.load_terms(os.path.join(os.path.dirname(os.path.abspath(__file__)), "terms.json"))
        self.model_function = model
        self.seen = []
        self.held = []

    def model(self, pair):
        from contextlib import nullcontext
        self.held.append(pair)
        return nullcontext()

    def raw(self, pair, sentences, model=None):
        prepared = [server.apply_terms(self.terms.get(pair, []), s) for s in sentences]
        self.seen.append((pair, prepared))
        return [self.model_function(s) for s in prepared]


class Pool(unittest.TestCase):
    def setUp(self):
        self.now = 0
        self.loads = []
        self.freed = 0
        def freed():
            self.freed += 1
        self.pool = server.ModelPool(lambda key: self.loads.append(key) or "model " + key, limit=2, idle=100, clock=lambda: self.now, freed=freed)

    def use(self, key):
        with self.pool.use(key) as model:
            return model

    def test_keeps_the_two_most_recently_used(self):
        self.assertEqual(self.use("a"), "model a")
        self.use("b"); self.use("a"); self.use("c")           # b is the least recently used: it goes
        self.assertEqual(self.pool.loaded(), ["a", "c"])
        self.assertEqual(self.freed, 1)                       # memory handed back before c was loaded
        self.use("a"); self.use("c")
        self.assertEqual(self.loads, ["a", "b", "c"])         # nothing loaded twice while it stayed
        self.use("b")
        self.assertEqual(self.loads, ["a", "b", "c", "b"])
        self.assertEqual(self.pool.loaded(), ["c", "b"])

    def test_a_model_in_use_is_never_unloaded(self):
        import threading
        with self.pool.use("a"), self.pool.use("b"):
            waiting = threading.Thread(target=self.use, args=("c",))
            waiting.start(); waiting.join(0.2)
            self.assertTrue(waiting.is_alive())               # both in use: the third waits
            self.assertEqual(self.pool.loaded(), ["a", "b"])
            self.now = 1000
            self.assertEqual(self.pool.drop_idle(), 0)
        waiting.join(5)
        self.assertFalse(waiting.is_alive())
        self.assertEqual(len(self.pool.loaded()), 2)
        self.assertIn("c", self.pool.loaded())

    def test_idle_models_are_let_go(self):
        self.use("a"); self.now = 60; self.use("b"); self.now = 120
        self.assertEqual(self.pool.drop_idle(), 1)
        self.assertEqual(self.pool.loaded(), ["b"])
        self.now = 500
        self.assertEqual(self.pool.drop_idle(), 1)
        self.assertEqual(self.pool.loaded(), [])
        never = server.ModelPool(lambda key: key, idle=0, clock=lambda: 10 ** 9)
        with never.use("a"):
            pass
        self.assertEqual(never.drop_idle(), 0)

    def test_a_load_does_not_hold_up_models_already_in_memory(self):
        import threading
        started, release = threading.Event(), threading.Event()
        def load(key):
            if key == "slow":
                started.set(); release.wait(5)
            return key
        pool = server.ModelPool(load, limit=2)
        with pool.use("fast"):
            pass
        loading = threading.Thread(target=lambda: pool.use("slow").__enter__())
        loading.start(); started.wait(5)
        done = []
        other = threading.Thread(target=lambda: [done.append(m) for m in [pool.use("fast").__enter__()]])
        other.start(); other.join(2)
        self.assertEqual(done, ["fast"])                      # not blocked by the load in progress
        # A second request for the model being loaded waits for that one load.
        same = threading.Thread(target=lambda: done.append(pool.use("slow").__enter__()))
        same.start(); same.join(0.2)
        self.assertTrue(same.is_alive())
        release.set(); loading.join(5); same.join(5)
        self.assertEqual(done, ["fast", "slow"])

    def test_no_slot_in_time_is_busy_not_an_endless_wait(self):
        pool = server.ModelPool(lambda key: key, limit=1, wait=0.2)
        with pool.use("a"):
            with self.assertRaises(server.Busy):
                with pool.use("b"):
                    pass
        with pool.use("b") as model:                           # free again afterwards
            self.assertEqual(model, "b")

    def test_a_step_holds_its_model_once_for_both_attempts(self):
        engine = FakeEngine(lambda s: "numero puuttuu")
        engine.translate(["Pay 50 now."], "en", "fi")
        self.assertEqual(engine.held, [("en", "fi")])          # first attempt and retry under one hold
        self.assertEqual(len(engine.seen), 2)

    def test_a_failed_load_leaves_room_for_the_next(self):
        def load(key):
            if key == "bad":
                raise OSError("missing")
            return key
        pool = server.ModelPool(load, limit=1)
        with self.assertRaises(OSError):
            with pool.use("bad"):
                pass
        with pool.use("good") as model:
            self.assertEqual(model, "good")


class Splitting(unittest.TestCase):
    def test_sentences(self):
        self.assertEqual(server.split_sentences("Hello Maria. Your limit is 3.5 per day! OK?"),
                         ["Hello Maria.", "Your limit is 3.5 per day!", "OK?"])
        self.assertEqual(server.split_sentences(""), [])

    def test_very_long_sentence_is_cut_at_a_space(self):
        parts = server.split_sentences("word " * 700)
        self.assertTrue(all(len(p) <= server.MAX_SENTENCE_CHARS for p in parts))
        self.assertEqual(" ".join(parts).split(), ("word " * 700).split())


class Checks(unittest.TestCase):
    def test_numbers(self):
        self.assertTrue(server.numbers_kept("Paid $1,250.50 on 12/03", "Pagado 1.250,50 $ el 12/03"))
        self.assertFalse(server.numbers_kept("You wagered 210 of 700", "Olet kierrättänyt 700"))
        # A number the source never had is as wrong as a missing one.
        self.assertFalse(server.numbers_kept("Pay 50 now.", "Pay 50 now plus 100."))
        self.assertFalse(server.numbers_kept("No fee.", "Fee 25."))
        self.assertFalse(server.numbers_kept("Pay 50.", "Pay 50 plus 50."))
        self.assertTrue(server.numbers_kept("No numbers", "Sin números"))

    def test_length(self):
        self.assertTrue(server.length_ok("OK", "Vale, de acuerdo"))
        self.assertFalse(server.length_ok("A sentence that is long enough to judge here.", "No"))
        self.assertFalse(server.length_ok("Hello", "  "))

    def test_names(self):
        self.assertTrue(server.names_kept("Hello Maria, thank you", "Hola María, gracias"))
        self.assertFalse(server.names_kept("Hello Maria, thank you", "Gracias por su modificación"))
        self.assertTrue(server.names_kept("Thank you. Maria will call", "x"))  # sentence start: not judged
        self.assertTrue(server.names_kept("We reply on Monday in English", "Respondemos el lunes en inglés"))
        # The warning flag judges only a lone name, not a capitalised heading.
        self.assertFalse(server.person_names_kept("Thank you Maria for writing", "Gracias por escribir"))
        self.assertTrue(server.person_names_kept("Thank you Maria for writing", "Gracias María por escribir"))
        self.assertTrue(server.person_names_kept("The Space Casino Support Team", "El equipo de soporte"))
        self.assertTrue(server.person_names_kept("See you on Monday then", "Nos vemos el lunes"))
        self.assertTrue(server.person_names_kept("- Your deposit was credited", "- Su depósito fue acreditado"))


class LinksAndPhrases(unittest.TestCase):
    def test_links_and_addresses_must_survive_exactly(self):
        source = "Write to support@example.com or visit https://example.com/help."
        self.assertTrue(server.safe(source, "Escriba a support@example.com o visite https://example.com/help."))
        self.assertFalse(server.safe(source, "Escriba a soporte@example.com o visite https://example.com/help."))
        self.assertFalse(server.safe(source, "Escriba a support@example.com o visite https://example.com/ayuda."))
        # A longer address that merely starts with the right one is a different address.
        self.assertFalse(server.safe("Write to support@example.com", "Escriba a support@example.com.es"))
        self.assertFalse(server.safe("Visit https://example.com/help", "Visite https://example.com/helpful"))
        self.assertFalse(server.safe("Thank you for writing.", "Gracias, visite https://example.com"))

    def test_an_email_address_the_model_broke_is_put_back(self):
        source = "Write to Support.Team@example.com today."
        self.assertEqual(server.repair(source, "Escribe a support.team ⁇ example.com hoy."), "Escribe a Support.Team@example.com hoy.")
        self.assertEqual(server.repair(source, "Sin dirección."), "Sin dirección.")
        engine = FakeEngine(lambda s: s.replace("@", " ⁇ "), pairs=(("en", "es"),))
        out, flags = engine.translate([source], "en", "es")
        self.assertEqual((out, flags), ([source], [False]))

    def test_keep_phrases(self):
        keep = ["Space Casino"]
        self.assertTrue(server.safe("The Space Casino Support Team", "El equipo de soporte de Space Casino", keep))
        self.assertTrue(server.safe("Space Casino", "Space Casinolla", keep))
        self.assertFalse(server.safe("The Space Casino Support Team", "El equipo de soporte de Casino Espacial", keep))
        self.assertTrue(server.safe("The Support Team", "El equipo de soporte", keep))

    def test_a_lost_brand_name_is_flagged(self):
        engine = FakeEngine(lambda s: "Equipo de Casino Espacial", pairs=(("en", "es"),))
        _, flags = engine.translate(["Space Casino Support Team"], "en", "es", ["Space Casino"])
        self.assertEqual(flags, [True])
        _, flags = engine.translate(["Space Casino Support Team"], "en", "es")
        self.assertEqual(flags, [False])


class Terms(unittest.TestCase):
    def setUp(self):
        self.terms = server.load_terms(os.path.join(os.path.dirname(os.path.abspath(__file__)), "terms.json"))

    def test_spanish_withdrawal_is_made_unambiguous(self):
        rules = self.terms[("es", "en")]
        self.assertEqual(server.apply_terms(rules, "Hice un retiro."), "Hice un retiro de dinero.")
        self.assertEqual(server.apply_terms(rules, "Retiros pendientes"), "Retiros de dinero pendientes")
        self.assertEqual(server.apply_terms(rules, "Mi retiro de fondos"), "Mi retiro de fondos")
        self.assertEqual(server.apply_terms(rules, "Quiero retirar"), "Quiero retirar")
        # "me retiro" is the verb (I am leaving), not a withdrawal of money.
        self.assertEqual(server.apply_terms(rules, "Me retiro del casino, cierren mi cuenta."), "Me retiro del casino, cierren mi cuenta.")
        self.assertEqual(server.apply_terms(rules, "Yo retiro mi queja"), "Yo retiro mi queja")

    def test_english_to_finnish(self):
        rules = self.terms[("en", "fi")]
        self.assertEqual(server.apply_terms(rules, "Withdrawal rejected"), "Money withdrawal rejected")
        self.assertEqual(server.apply_terms(rules, "Your withdrawal request"), "Your withdrawal request")

    def test_missing_file_means_no_terms(self):
        self.assertEqual(server.load_terms("/nonexistent/terms.json"), {})


class Steps(unittest.TestCase):
    def test_lines_blank_lines_and_indent_survive(self):
        engine = FakeEngine(lambda s: s.upper())
        out, flags = engine.translate(["Hi Carlos,\n\n  - one thing.\n- two. Three!\n"], "es", "en")
        self.assertEqual(out, ["HI CARLOS,\n\n  - ONE THING.\n- TWO. THREE!\n"])
        self.assertEqual(flags, [False])
        # Every sentence of every text went to the model in one batch.
        self.assertEqual(len(engine.seen), 1)

    def test_a_dropped_number_is_retried_with_the_whole_line(self):
        def model(sentence):
            if sentence == "You wagered 210 of 700.":
                return "Olet kierrättänyt 700."            # lost a number
            if sentence.startswith("Your bonus is 35x. You wagered"):
                return "Bonuksesi on 35x. Olet kierrättänyt 210/700."
            return "ok " + sentence
        engine = FakeEngine(model)
        out, flags = engine.translate(["Your bonus is 35x. You wagered 210 of 700."], "en", "fi")
        self.assertEqual(out, ["Bonuksesi on 35x. Olet kierrättänyt 210/700."])
        self.assertEqual(flags, [False])

    def test_still_wrong_after_the_retry_is_flagged_not_hidden(self):
        engine = FakeEngine(lambda s: "numero puuttuu")
        out, flags = engine.translate(["Pay 50 now.", "No numbers here at all, friend."], "en", "fi")
        self.assertEqual(flags, [True, False])

    def test_lost_name_prefers_the_whole_line(self):
        def model(sentence):
            if sentence == "Hello Maria, thank you for contacting us.":
                return "Gracias por enviarnos tu modificación."
            return "Hola Maria, gracias. Su caso está listo."
        engine = FakeEngine(model, pairs=(("en", "es"),))
        out, _ = engine.translate(["Hello Maria, thank you for contacting us. Your case is ready."], "en", "es")
        self.assertEqual(out, ["Hola Maria, gracias. Su caso está listo."])

    def test_a_name_lost_in_both_attempts_is_flagged(self):
        engine = FakeEngine(lambda s: "Gracias por su mensaje de hoy.", pairs=(("en", "es"),))
        _, flags = engine.translate(["Thank you Maria for your message."], "en", "es")
        self.assertEqual(flags, [True])

    def test_pivot_and_unsupported(self):
        engine = FakeEngine(lambda s: s + "!", pairs=(("es", "en"), ("en", "fi")))
        out, _ = engine.translate(["Hola"], "es", "fi")
        self.assertEqual(out, ["Hola!!"])
        self.assertEqual([pair for pair, _ in engine.seen], [("es", "en"), ("en", "fi")])
        with self.assertRaises(LookupError):
            engine.translate(["Hola"], "fi", "es")
        self.assertEqual(engine.languages(), [
            {"code": "en", "targets": ["fi"]}, {"code": "es", "targets": ["en", "fi"]}, {"code": "fi", "targets": []}])


if __name__ == "__main__":
    unittest.main()
