import React, { useEffect, useState } from 'react';
import {
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  View,
} from 'react-native';

const phrases = [
  'HOT reload ready!',
  'Everything is in sync.',
  'Your preview is up to date.',
  'Changes show up instantly.',
  'Ready for your next idea?',
];

function App() {
  const [phraseIndex, setPhraseIndex] = useState(0);
  const [typedText, setTypedText] = useState('');

  useEffect(() => {
    let position = 0;
    let deleting = false;
    let pauseTicks = 0;
    const timer = setInterval(() => {
      const phrase = phrases[phraseIndex];
      if (!deleting && position < phrase.length) {
        position += 1;
        setTypedText(phrase.slice(0, position));
      } else if (!deleting && pauseTicks < 8) {
        pauseTicks += 1;
      } else if (!deleting) {
        deleting = true;
      } else if (position > 0) {
        position -= 1;
        setTypedText(phrase.slice(0, position));
      } else {
        clearInterval(timer);
        setPhraseIndex((current) => (current + 1) % phrases.length);
      }
    }, 85);
    return () => clearInterval(timer);
  }, [phraseIndex]);

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar barStyle="dark-content" backgroundColor="#F5F8F3" />
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.header}>
          <View style={styles.brand}>
            <View style={styles.brandMark}>
              <View style={styles.markTop} />
              <View style={styles.markBottom} />
            </View>
            <Text style={styles.brandName}>SIMUWEB</Text>
          </View>
          <View style={styles.onlineTag}>
            <View style={styles.onlineDot} />
            <Text style={styles.onlineText}>ONLINE</Text>
          </View>
        </View>

        <View style={styles.intro}>
          <Text style={styles.eyebrow}>YOUR DEVELOPMENT SPACE</Text>
          <Text style={styles.heading}>{typedText}<Text style={styles.cursor}>|</Text></Text>
          <Text style={styles.subtitle}>A live preview of your app environment.</Text>
        </View>

        <View style={styles.liveCard}>
          <View style={styles.liveCardTop}>
            <View style={styles.liveLabelWrap}>
              <View style={styles.liveDot} />
              <Text style={styles.liveLabel}>LIVE PREVIEW</Text>
            </View>
            <Text style={styles.liveVersion}>v0.89</Text>
          </View>
          <View style={styles.previewIcon}>
            <View style={styles.previewIconInner} />
            <View style={styles.previewSpark} />
          </View>
          <Text style={styles.cardTitle}>Ready for your next idea?</Text>
          <Text style={styles.cardBody}>
            Make a change in App.tsx and watch it appear here instantly.
          </Text>
          <View style={styles.cardFooter}>
            <View style={styles.syncGlyph}><Text style={styles.syncGlyphText}>↻</Text></View>
            <Text style={styles.syncText}>Changes sync automatically</Text>
            <View style={styles.arrowCircle}><Text style={styles.arrow}>↗</Text></View>
          </View>
        </View>

        <View style={styles.sectionHeading}>
          <Text style={styles.sectionTitle}>Environment</Text>
          <Text style={styles.sectionMeta}>THIS SESSION</Text>
        </View>

        <View style={styles.environmentCard}>
          <View style={styles.envRow}>
            <View style={[styles.envIcon, styles.blueIcon]}><Text style={styles.envIconText}>⌘</Text></View>
            <View style={styles.envCopy}>
              <Text style={styles.envTitle}>Bundler</Text>
              <Text style={styles.envSubtitle}>Metro · file sync</Text>
            </View>
            <View style={styles.connected}><View style={styles.connectedDot} /><Text style={styles.connectedText}>Connected</Text></View>
          </View>
          <View style={styles.divider} />
          <View style={styles.envRow}>
            <View style={[styles.envIcon, styles.purpleIcon]}><Text style={styles.envIconText}>◇</Text></View>
            <View style={styles.envCopy}>
              <Text style={styles.envTitle}>Runtime</Text>
              <Text style={styles.envSubtitle}>Hermes · iOS Simulator</Text>
            </View>
            <View style={styles.runtimePill}><Text style={styles.runtimeText}>NATIVE</Text></View>
          </View>
        </View>

        <View style={styles.bottomNote}>
          <View style={styles.bottomLine} />
          <Text style={styles.bottomText}>BUILT FOR THE WAY YOU BUILD</Text>
          <View style={styles.bottomLine} />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#F5F8F3' },
  content: { paddingHorizontal: 24, paddingTop: 12, paddingBottom: 28 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 37 },
  brand: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  brandMark: { width: 29, height: 29, borderRadius: 9, backgroundColor: '#6F9486', alignItems: 'center', justifyContent: 'center', gap: 3 },
  markTop: { width: 12, height: 4, borderRadius: 2, backgroundColor: '#E9D98A', transform: [{ translateX: 2 }] },
  markBottom: { width: 12, height: 4, borderRadius: 2, backgroundColor: '#FFFFFF', transform: [{ translateX: -2 }] },
  brandName: { color: '#34443D', fontSize: 13, fontWeight: '800', letterSpacing: 1.6 },
  onlineTag: { flexDirection: 'row', alignItems: 'center', gap: 7, backgroundColor: '#E8F6F1', paddingHorizontal: 11, paddingVertical: 7, borderRadius: 20 },
  onlineDot: { width: 6, height: 6, borderRadius: 3, backgroundColor: '#25A982' },
  onlineText: { color: '#25866C', fontSize: 9, fontWeight: '800', letterSpacing: 1.1 },
  intro: { marginBottom: 24 },
  eyebrow: { color: '#8390A3', fontSize: 10, fontWeight: '700', letterSpacing: 1.7, marginBottom: 10 },
  heading: { color: '#34443D', fontSize: 38, lineHeight: 43, fontWeight: '800', letterSpacing: -1.4 },
  cursor: { color: '#6F9486' },
  subtitle: { color: '#78869A', fontSize: 14, marginTop: 10, lineHeight: 20 },
  liveCard: { borderRadius: 25, padding: 22, backgroundColor: '#6F9486', overflow: 'hidden', marginBottom: 29 },
  liveCardTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  liveLabelWrap: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  liveDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#E9D98A' },
  liveLabel: { color: '#E8F1EB', fontSize: 9, fontWeight: '800', letterSpacing: 1.4 },
  liveVersion: { color: '#D8E6DC', fontSize: 10, fontWeight: '700', letterSpacing: 1 },
  previewIcon: { height: 70, width: 70, borderRadius: 23, backgroundColor: '#5C8174', alignItems: 'center', justifyContent: 'center', marginTop: 23, marginBottom: 17, position: 'relative' },
  previewIconInner: { width: 28, height: 28, borderRadius: 10, borderWidth: 2, borderColor: '#E9D98A', transform: [{ rotate: '45deg' }] },
  previewSpark: { position: 'absolute', width: 8, height: 8, borderRadius: 4, backgroundColor: '#FFFFFF', top: 16, right: 15 },
  cardTitle: { color: '#FFFFFF', fontSize: 20, fontWeight: '700', letterSpacing: -0.3 },
  cardBody: { color: '#E8F1EB', fontSize: 13, lineHeight: 19, marginTop: 7, maxWidth: 260 },
  cardFooter: { borderTopWidth: 1, borderTopColor: '#87A79A', marginTop: 20, paddingTop: 15, flexDirection: 'row', alignItems: 'center' },
  syncGlyph: { width: 25, height: 25, borderRadius: 8, backgroundColor: '#5C8174', alignItems: 'center', justifyContent: 'center', marginRight: 9 },
  syncGlyphText: { color: '#E9D98A', fontSize: 17, lineHeight: 20 },
  syncText: { color: '#F0F5F1', fontSize: 11, fontWeight: '600', flex: 1 },
  arrowCircle: { width: 26, height: 26, borderRadius: 13, backgroundColor: '#5C8174', alignItems: 'center', justifyContent: 'center' },
  arrow: { color: '#FFFFFF', fontSize: 13 },
  sectionHeading: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 13 },
  sectionTitle: { color: '#34443D', fontSize: 17, fontWeight: '700', letterSpacing: -0.3 },
  sectionMeta: { color: '#9AA5B4', fontSize: 9, fontWeight: '700', letterSpacing: 1.2 },
  environmentCard: { backgroundColor: '#FFFFFF', borderRadius: 19, paddingHorizontal: 15, borderWidth: 1, borderColor: '#E9EDF2' },
  envRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 15 },
  envIcon: { height: 38, width: 38, borderRadius: 12, alignItems: 'center', justifyContent: 'center', marginRight: 12 },
  blueIcon: { backgroundColor: '#EDF4FF' },
  purpleIcon: { backgroundColor: '#F2EEFF' },
  envIconText: { color: '#617EAF', fontSize: 18, fontWeight: '600' },
  envCopy: { flex: 1 },
  envTitle: { color: '#26364D', fontSize: 13, fontWeight: '700', marginBottom: 3 },
  envSubtitle: { color: '#8995A5', fontSize: 11 },
  connected: { flexDirection: 'row', alignItems: 'center', gap: 5 },
  connectedDot: { width: 5, height: 5, borderRadius: 3, backgroundColor: '#36B68D' },
  connectedText: { color: '#5E9B84', fontSize: 9, fontWeight: '600' },
  divider: { height: 1, backgroundColor: '#F0F2F5', marginLeft: 50 },
  runtimePill: { borderRadius: 6, paddingHorizontal: 7, paddingVertical: 5, backgroundColor: '#F4F1FF' },
  runtimeText: { color: '#8170BE', fontSize: 8, fontWeight: '800', letterSpacing: 0.6 },
  bottomNote: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10, marginTop: 25 },
  bottomLine: { height: 1, flex: 1, backgroundColor: '#E3E8EE' },
  bottomText: { color: '#A6AFBB', fontSize: 8, letterSpacing: 1.1, fontWeight: '700' },
});

export default App;
